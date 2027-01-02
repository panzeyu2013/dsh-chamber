#!/usr/bin/env node
/**
 * build-swift-app.mjs —— Swift 原生壳 .app 打包（design 25 §3.2/§8.4）
 *
 * 产物布局（SwiftPM 可执行 + 资源包 + 装配 sidecar）：
 *   <out>/dsh-chamber.app/Contents/
 *     Info.plist                      ← macos/Info.plist.template（__VERSION__ 替换）
 *     MacOS/dsh-chamber               ← swift build -c release 产物（SwiftPM target DSHChamber）
 *     Resources/
 *       icon.icns                     ← packages/desktop/resources/icon.icns（缺件 fail
 *                                       closed——旧 Electron macOS 打包的 mac.icon 缺件同样 fatal）
 *       DSHChamber_DSHChamber.bundle   ← SwiftPM 资源包（bridge-shim 等）；
 *         **必须放 Contents/Resources**（放 .app 根会被 codesign 判为未密封内容）
 *       <lang>.lproj         ← 本地化：从资源包平移出来的
 *         Localizable.strings，**必须落在 Contents/Resources 根**（Bundle.main 与
 *         系统框架的本地化解析层）；缺席即装配期 fail（assertLocalizationsPresent）
 *       sidecar/{primary-runtime/, office-skills/, sidecar.js, local-host-launcher.js, package.json, dist/…}
 *                                     ← build-sidecar 产物（单 Node 裁决：装配内唯一的
 *                                     Node 在 primary-runtime/dependencies/node/bin/node）
 *       dist/web/                     ← renderer 产物（可选；sidecar 静态伺服；
 *                                       过滤 *.map 与 .vite/，与 Windows Electron build.files
 *                                       逐条对齐）
 *
 * 步骤：swift build（可 --skip-build）→ 组装（sidecar 必须自带 primary-runtime
 * payload 内的可执行 Node（`primary-runtime/dependencies/node/bin/node`，单 Node 裁决：
 * 没有独立 dsh-chamber-helper）与 sidecar.js、office-skills 资产，且
 * sidecar/package.json 版本必须等于壳版本——都在 build 时断言）→ 架构一致性断言（.app 可执行 vs payload Node，lipo；
 * 不一致的 .app 能签名打包、运行时才崩）→ Info.plist 渲染（plutil -lint）→ 嵌套签名
 * （sidecar/primary-runtime/dependencies/node/bin/node 与 LibreOffice kit 的 native helper，Developer ID 时带 hardened runtime + 各自最小权限：payload Node 用 entitlements.node.plist，LibreOffice helper 用仅 allow-jit 的 entitlements.jit.plist）→ 主签名
 * （--identity 缺省 ad-hoc `-`）→ zip（ditto）/ dmg（dmg.mjs：可写镜像 +
 * Finder 布局 + ULFO，卷内含 /Applications 快捷方式、背景箭头与图标定位）。
 *
 * 离线/沙箱：--skip-build 复用已有 .build 产物；--skip-sidecar 允许无
 * 产物时只验壳装配（此时不做 node 架构比对）；--no-sign/--no-dmg/--no-zip
 * 分步跳过。
 *
 * --dry-run：不写盘，但把**已解析的计划**（app/可执行/产物名/feed/公钥
 * 成对性、stable/beta 双通道 feed 形状）全部打印并做一致性断言
 * （dryRunPlanReport）。发版打包脚本套件覆盖计划校验与无写入行为。
 *
 * CFBundleVersion：Sparkle 以它（而非 CFBundleShortVersionString）做版本
 * 比较，映射见 bundleVersionFor：稳定版 X.Y.Z → X.Y.Z.999999999，beta
 * X.Y.Z-beta.N → X.Y.Z.N；同 base 的 beta.N < beta.N+1 < final。
 *
 * 产物路径是**精确路径**（artifactBasename 单源）：发布腿只上传这些精确文件，
 * 绝不 glob 输出目录（复用工作目录时旧版本归档会被 *.dmg/*.zip 一并上传）。
 *
 * 注意：entitlements plist **不能带 XML 注释**——codesign 的
 * AMFIUnserializeXML 解析器对注释/非 ASCII 文本直接报
 * "Failed to parse entitlements"；权限集理由写在 design 25 §4.3/§8.4，不写在 plist 里。
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry, runCliTool } from '../../scripts/lib/cli.mjs'
// 共享装配 seam（monorepo 内相对导入，同 packages/desktop/scripts/
// build-swift-app.test.mjs 的反向引用）：bundle 内符号链接归一化必须与
// sidecar 装配同源，绝不允许两份实现漂移。
import { copyTree, normalizeSymlinks } from '../../packages/desktop/scripts/build-sidecar.mjs'
import { assertPackArtifactsFresh } from '../../packages/desktop/scripts/pack-input-guards.mjs'
import { payloadNodePath } from '../../scripts/lib/sidecar-assembly.mjs'
import { copyFileClone, copyTreeClone } from '../../scripts/lib/clone-copy.mjs'
// office 资产清单单源（`office/SKILL.md`，alpha.2 资产面；生成器 = prepare:office-assets）。
import { OFFICE_SKILL_FILES } from '../../packages/desktop/scripts/prepare-office-assets.mjs'
// beta feed 的滚动 tag 单源在 release-artifacts.mjs（release.yml 的 job env
// 与它逐字锁步）——装配脚本据此在 dry-run 计划里断言通道 URL 形状。
import { NATIVE_BETA_ROLLING_TAG } from '../../scripts/release/preflight/release-artifacts.mjs'
// 样式化 DMG（Finder 背景箭头 + 图标定位 + /Applications 快捷
// 方式）的**单一实现**。正式发布腿（release.yml 公证步）调用同文件的 CLI——
// 两处各写一份必然漂移，实现与背景资产都收敛在 macos/scripts/dmg.mjs。
import { createStyledDmg } from './dmg.mjs'
import { reuseSignedLeaf } from './signed-leaf-reuse.mjs'
// **装配内门**：.app 里已拷入的字节就是最终发布字节，
// 因此标记载体只在**一处**定义（scripts/lib/scoper-markers.mjs，跨包相对导入同
// build-sidecar 的 seam 先例）——绝不在装配脚本里再写一套标记。
import { inspectScoperArtifact } from '../../scripts/lib/scoper-markers.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const macosDir = path.resolve(here, '..')
const repoRoot = path.resolve(macosDir, '..')
const desktopDir = path.join(repoRoot, 'packages', 'desktop')
const checkoutWebDistDir = path.join(desktopDir, 'dist', 'web')

/** 默认 .app 名与产物名（可见名；发布腿用 --app-name/--artifact-basename 显式覆盖）。 */
export const APP_NAME = 'dsh-chamber'
/** SwiftPM executable target / 模块名：构建产物 = .build/<config>/DSHChamber。 */
export const MODULE_NAME = 'DSHChamber'
/** bundle 内可执行名（活动监视器/进程名）——与可见产品名同源。 */
export const EXECUTABLE_NAME = APP_NAME
/** SwiftPM 资源包名（target 名重复一次，见 Package.swift target DSHChamber）。 */
export const RESOURCE_BUNDLE_NAME = `${MODULE_NAME}_${MODULE_NAME}.bundle`
export const BRIDGE_SHIM_SOURCE = path.join(macosDir, 'Sources', MODULE_NAME, 'Resources', 'bridge-shim.js')

/**
 * 本地化集合：三处必须逐字同源——这里、Package.swift 的两个
 * .process("Resources/<locale>.lproj")、Info.plist.template 的
 * CFBundleLocalizations。目录名用 Apple 的脚本拼写（zh-Hans，不是 zh_CN/zh-CN），
 * 因为壳内 ShellLanguagePolicy.appleLanguagesOverride 覆盖的就是这两个值。
 */
export const LOCALIZATIONS = ['en', 'zh-Hans', 'ja', 'es', 'fr', 'de', 'ru', 'pt']
const MICROPHONE_USAGE_KEY = 'NSMicrophoneUsageDescription'
const LOCALIZATION_FILENAMES = ['Localizable.strings', 'InfoPlist.strings']
const LOCALIZATION_FILES = LOCALIZATIONS.flatMap((locale) =>
  LOCALIZATION_FILENAMES.map((file) => localizationFile('', locale, file)))

/** <Resources>/<locale>.lproj 的精确路径（装配拷贝 / dry-run 打印 / 断言共用）。 */
export function localizationDir(resourcesDir, locale) {
  return path.join(resourcesDir, `${locale}.lproj`)
}

/** <Resources>/<locale>.lproj 内的 strings 文件路径。 */
export function localizationFile(resourcesDir, locale, file = 'Localizable.strings') {
  return path.join(localizationDir(resourcesDir, locale), file)
}

/**
 * 装配断言：本地化资源缺席即 fail（响亮、带每个缺失文件的精确路径）。
 * 缺口的后果是「zh 系统上原生面回退英文/键名」，绝不能静默通过——与 bridge-shim
 * 的 fail-closed 同纪律。origin 用于把来源（SwiftPM 资源包）写进报错。
 */
export function assertLocalizationsPresent(resourcesDir, origin = '', exists = existsSync) {
  const missing = LOCALIZATION_FILES
    .map((file) => path.join(resourcesDir, file))
    .filter((file) => !exists(file))
  if (missing.length > 0) {
    throw new Error('缺本地化资源：' + missing.join('、')
      + (origin
        ? `（来源 ${origin}——SwiftPM 资源形态变了，或 Package.swift 缺 defaultLocalization / .process("…lproj")？）`
        : ''))
  }
}

function assertMicrophoneUsageDescription(file, runner = quiet) {
  const result = runner('plutil', ['-extract', MICROPHONE_USAGE_KEY, 'raw', '-expect', 'string', '-o', '-', file])
  if (result.status !== 0 || result.stdout.trim() === '') {
    throw new Error(`麦克风用途说明缺失或无法读取（${MICROPHONE_USAGE_KEY}）：${file}`)
  }
}

/**
 * 装配断言（内容级，fail-closed）：本地化文件复制到落点后，落点必须与源
 * **逐字节相等**，且能被系统自带 plutil 解析（`plutil -lint` 非 0 = 坏文件）。
 * InfoPlist.strings 同时验证非空的麦克风用途说明。runner 默认使用系统 plutil。
 */
export function assertLocalizationsContent(sourceResourcesDir, resourcesDir, runner = quiet) {
  for (const file of LOCALIZATION_FILES) {
    const source = path.join(sourceResourcesDir, file)
    const destination = path.join(resourcesDir, file)
    if (!existsSync(destination)) {
      throw new Error('本地化内容断言（fail-closed）：装配落点缺文件 ' + destination
        + '（源 ' + source + '）')
    }
    const sourceBytes = readFileSync(source)
    const destinationBytes = readFileSync(destination)
    if (!sourceBytes.equals(destinationBytes)) {
      throw new Error('本地化内容断言（fail-closed）：落点与源不逐字节相等 ' + destination
        + `（源 ${source}：${sourceBytes.length} 字节 / 落点：${destinationBytes.length} 字节）`)
    }
    if (path.basename(file) === 'InfoPlist.strings') {
      assertMicrophoneUsageDescription(destination, runner)
    } else {
      const lint = runner('plutil', ['-lint', destination])
      if (lint.status !== 0) {
        throw new Error('本地化内容断言（fail-closed）：plutil 拒绝解析 ' + destination
          + `（exit ${lint.status}）——${(lint.stderr || lint.stdout).trim()}`)
      }
    }
  }
}

/** Info.plist.template 的 CFBundleLocalizations 解析（纯函数，单测直测）。
 *  返回声明的 locale 数组；键/数组缺席 → null（调用方 loud）。 */
export function plistLocalizations(template) {
  const block = /<key>CFBundleLocalizations<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(template)
  if (block === null) return null
  return [...block[1].matchAll(/<string>([^<]+)<\/string>/g)].map((match) => match[1])
}

export function appLayout(outDir, appName = APP_NAME, artifactBasename = APP_NAME) {
  const appDir = path.join(outDir, `${appName}.app`)
  const contentsDir = path.join(appDir, 'Contents')
  const resourcesDir = path.join(contentsDir, 'Resources')
  return {
    outDir,
    appDir,
    contentsDir,
    macOsDir: path.join(contentsDir, 'MacOS'),
    resourcesDir,
    infoPlist: path.join(contentsDir, 'Info.plist'),
    executable: path.join(contentsDir, 'MacOS', EXECUTABLE_NAME),
    // 资源包放 Contents/Resources（**不能放 .app 根**：codesign 会报
    // "unsealed contents present in the bundle root"；运行时由
    // ChamberResources 按 Bundle.main.resourceURL 定位——见该文件头注释）。
    resourceBundle: path.join(resourcesDir, RESOURCE_BUNDLE_NAME),
    // 本地化必须平移到 Contents/Resources 这一层（Bundle.main 与系统框架
    // 的 preferredLocalizations 解析都看它；资源包内的 .lproj 只服务 Bundle.module）。
    localizationsDir: resourcesDir,
    icon: path.join(resourcesDir, 'icon.icns'),
    sidecarDir: path.join(resourcesDir, 'sidecar'),
    // Sparkle 等内嵌框架放 Contents/Frameworks；可执行靠
    // @executable_path/../Frameworks 的 rpath 找到它（见下方 embedSparkle）。
    frameworksDir: path.join(contentsDir, 'Frameworks'),
    webDist: path.join(resourcesDir, 'dist', 'web'),
    zipPath: path.join(outDir, `${artifactBasename}.zip`),
    dmgPath: path.join(outDir, `${artifactBasename}.dmg`),
  }
}

/** 优先使用同配置 SwiftPM 产品，候选的 Mach-O 必须覆盖主程序的所有架构。 */
export function findSparkleFramework(packageRoot, appSlices = [process.arch === 'x64' ? 'x86_64' : process.arch], config = 'release') {
  const supportsApp = (framework) => {
    try {
      const slices = machOArchs(path.join(framework, 'Sparkle'), { normalize: false })
      return appSlices.every(slice => slices.includes(slice))
    } catch {
      return false
    }
  }
  const product = path.join(packageRoot, '.build', config, 'Sparkle.framework')
  if (supportsApp(product)) return product
  const artifacts = path.join(packageRoot, '.build', 'artifacts', 'sparkle')
  if (!existsSync(artifacts)) return null
  for (const xcframework of globDirs(artifacts, 'Sparkle.xcframework')) {
    for (const slice of readdirSync(xcframework)) {
      const framework = path.join(xcframework, slice, 'Sparkle.framework')
      if (supportsApp(framework)) return framework
    }
  }
  return null
}

/** 递归找目录名（exactly-one 语义不需要；仅供 findSparkleFramework 使用）。 */
function globDirs(root, name) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > 6) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const next = path.join(dir, entry.name)
      if (entry.name === name) { found.push(next); continue }
      walk(next, depth + 1)
    }
  }
  walk(root, 0)
  return found
}

/** 在签名前嵌入 Sparkle.framework。链接了 Sparkle 的壳必须有内嵌框架。 */
function embedSparkle(layout, options, io, appSlices, locateFramework = findSparkleFramework) {
  const configured = options.sparkleFeed !== '' && options.sparklePublicKey !== ''
  const framework = locateFramework(macosDir, appSlices, options.config)
  if (framework === null) {
    const linked = quiet('otool', ['-L', layout.executable])
    if (linked.status !== 0) throw new Error(`无法确认壳链接的框架：${linked.stderr.trim()}`)
    if (configured || linked.stdout.includes('/Sparkle.framework/')) {
      throw new Error(`找不到兼容的 Sparkle.framework（主程序架构 ${appSlices.join('/')}；用同一配置和架构构建 Swift 壳）`)
    }
    return false
  }
  mkdirSync(layout.frameworksDir, { recursive: true })
  const destination = path.join(layout.frameworksDir, 'Sparkle.framework')
  rmSync(destination, { recursive: true, force: true })
  // verbatimSymlinks 必须有：Node 缺省会把框架里的相对符号链接（Sparkle ->
  // Versions/Current/Sparkle 等）改写成指向 SwiftPM 制品的绝对路径——codesign 随即
  // 报 "unsealed contents present in the root directory of an embedded framework"，
  // 且 bundle 里出现逃出自身的链接；把链接**物化**（normalizeSymlinks）又会得到
  // "bundle format is ambiguous (could be app or framework)"（实测）。
  copyTreeClone(framework, destination)
  const escaping = findEscapingSymlinks(destination)
  if (escaping.length > 0) {
    throw new Error(`Sparkle.framework 含逃出自身的符号链接：${escaping.join(', ')}`)
  }
  io.log(`[build-swift-app] Sparkle.framework → ${destination}`)
  // rpath：swift build 的链接行已带 @executable_path/../Frameworks（缺省 swiftArgs），
  // 但 --skip-build 复用旧产物时未必有——这里补齐并校验（失败 = 启动期 dyld 找不到）。
  quiet('install_name_tool', ['-add_rpath', '@executable_path/../Frameworks', layout.executable])
  const otool = quiet('otool', ['-l', layout.executable])
  if (!otool.stdout.includes('@executable_path/../Frameworks')) {
    throw new Error('可执行缺少 @executable_path/../Frameworks rpath——嵌入的 Sparkle 在启动期会找不到')
  }
  return true
}
export function buildOutputDir(config) {
  return path.join(macosDir, '.build', config)
}

/** SwiftPM 资源包的「资源目录」——两种后端形态不同：
 *  - `native`（旧默认）：扁平资源包 `<bundle>/bridge-shim.js`；
 *  - `swiftbuild`（Swift 6.4+ 默认）：多一层 `<bundle>/Contents/Resources/bridge-shim.js`。
 *  装配态只认扁平形态（运行期 `ChamberResources` 按 `<Resources>/<bundle>/<name>` 查找，
 *  release.yml 的资源断言同样按该路径），所以这里统一收敛到资源目录再拷：两种后端
 *  产出同一个扁平资源包。判定用目录形态而不是文件名——将来资源包加文件也不必回来改。 */
export function resourceBundleResourcesDir(bundleDir, exists = existsSync) {
  const nested = path.join(bundleDir, 'Contents', 'Resources')
  return exists(nested) ? nested : bundleDir
}

/** Require the resource to match the verified source, including with --skip-build. */
export function assertBridgeShimMatches(resourceBundleDir, expected) {
  const installed = path.join(resourceBundleDir, 'bridge-shim.js')
  if (!existsSync(installed)) {
    throw new Error('资源包缺 bridge-shim.js：' + installed)
  }
  if (!readFileSync(installed).equals(expected)) {
    throw new Error('资源包的 bridge-shim.js 与当前源码不一致：' + installed
      + '（源码 ' + BRIDGE_SHIM_SOURCE + '）。重新构建该 SwiftPM 配置后再装配')
  }
}

/**
 * 装配断言（fail-closed）：.app 内 sidecar/package.json 的 version 必须与壳版本
 * **逐字相等**。
 *
 * 为什么在装配期比：sidecar 的 package.json version 是 shell-core / sidecar-ctx
 * 的 shellVersion 基准（运行时按 sibling package.json 读），override 与
 * activation journal 的「壳换了」判别也用它；壳自身版本写进 Info.plist 的
 * CFBundleShortVersionString——两者同源于 packages/desktop/package.json。复用旧
 * 装配目录（或手工替换 sidecar）会让两处漂移：壳自报新版本、sidecar 自报旧版本
 * 时，运行时把 override 判成「另一只壳」而静默失效用户已选的运行时版本。
 * 运行时侧不做这项比较（ready 帧的 shellVersion 只被 AppDelegate 记日志），
 * 所以装配期是唯一能拦下它的地方。
 * @param {string} sidecarDir - .app 内 sidecar 目录。
 * @param {string} shellVersion - 壳版本（与 Info.plist 同一来源）。
 * @param {typeof readFileSync} [read] - 读取注入（单测直测失败分支）。
 * @param {typeof existsSync} [exists] - 存在性注入（单测直测失败分支）。
 * @returns {string} 已校验的 sidecar 版本。
 */
export function assertSidecarVersionMatchesShell(
  sidecarDir,
  shellVersion,
  read = readFileSync,
  exists = existsSync,
) {
  const manifestPath = path.join(sidecarDir, 'package.json')
  if (!exists(manifestPath)) {
    throw new Error(`sidecar 装配目录缺 package.json：${manifestPath}——版本相等校验的输入缺失（先跑 build:sidecar）`)
  }
  let manifest
  try {
    manifest = JSON.parse(read(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`sidecar package.json 不是合法 JSON：${manifestPath}——`
      + (error instanceof Error ? error.message : String(error)))
  }
  if (manifest === null || typeof manifest !== 'object'
    || typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error(`sidecar package.json 缺 version：${manifestPath}（无法与壳版本 ${shellVersion} 比对）`)
  }
  if (manifest.version !== shellVersion) {
    throw new Error(
      `sidecar 版本与壳版本不一致（fail-closed）：sidecar ${manifest.version} ≠ 壳 ${shellVersion}`
      + `——${manifestPath} 来自另一次构建？重跑 pnpm run build:sidecar 后重新装配`,
    )
  }
  return manifest.version
}

/**
 * 嵌套 Mach-O 是否为装配内唯一的 payload Node（需要 JIT/可写可执行内存权限的
 * 唯一一种嵌套二进制，design 25 §3.2「捆绑 node 另加」）。纯函数，单测直测：
 * 签名循环按它决定是否带 entitlements.node.plist。
 * @param {string} file - 待签名的嵌套文件绝对路径。
 * @param {string} sidecarDir - .app 内 sidecar 目录。
 * @returns {boolean}
 */
export function isBundledPayloadNode(file, sidecarDir) {
  return path.resolve(file) === path.resolve(payloadNodePath(sidecarDir))
}

/**
 * 嵌套 Mach-O 是否为 dsh 运行时线里 LibreOffice kit 的原生 helper
 * （`vendor/dsh/node_modules/@deepseek-ai/libreoffice-kit-darwin-<arch>/bin/<helper>`）。
 * 该 helper 需要且只需要 JIT（`allow-jit`）：LibreOffice 的 C++/binary UNO bridge
 * 在运行期生成机器码（LibreOffice core 的 hardened_runtime.xcent.in 原文；
 * 上游 desktop 同样只给 helper jit-entitlements.plist）。纯函数，签名循环按它
 * 决定是否带 entitlements.jit.plist。
 *
 * 文件名不写死：kit 0.1.5 的 helper 是 `bin/libreoffice-kit`，kit 0.2.3（rc.2）
 * 改为 `bin/dsoffice`；上游 rc.2 的 macOS 运行时签名判定同样只匹配 `bin/<file>`
 * （apps/desktop/scripts/macos-runtime.ts）。写死旧名会让改名后的 helper 静默
 * 丢掉 JIT 权限，运行期 UNO bridge 直接崩——所以按目录形状匹配，具体可执行名由
 * assertBundledLibreOfficeHelperEntitlements 从 prebuilds.json 读取。
 * @param {string} file - 待签名的嵌套文件绝对路径。
 * @param {string} sidecarDir - .app 内 sidecar 目录。
 * @returns {boolean}
 */
export function isBundledLibreOfficeHelper(file, sidecarDir) {
  const relative = path.relative(path.resolve(sidecarDir), path.resolve(file)).split(path.sep).join('/')
  return /^vendor\/dsh\/node_modules\/@deepseek-ai\/libreoffice-kit-darwin-(?:arm64|x64)\/bin\/[^/]+$/u.test(relative)
}

/**
 * 引擎包声明的 helper 相对路径：优先读 prebuilds.json 的 `engine.executable`（Kit
 * 0.2.3 的契约），读不到时回退两个已知名字（0.2.3 dsoffice / 0.1.5 libreoffice-kit），
 * 让核验在两步升级窗口里都成立。
 * @param {string} engineDir - 引擎包目录绝对路径。
 * @returns {string[]} 候选相对路径（相对引擎包目录）。
 */
export function libreOfficeHelperCandidates(engineDir) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(engineDir, 'prebuilds.json'), 'utf8'))
    const entry = manifest?.engine?.executable
    if (typeof entry === 'string' && entry !== '') return [entry]
  } catch {
    // 缺/坏 prebuilds.json 时回退已知名字；文件在场性仍由下面的核验 fail-closed。
  }
  return ['bin/dsoffice', 'bin/libreoffice-kit']
}

/**
 * 装配后核验 LibreOffice kit 原生 helper 的 `allow-jit` entitlement（fail-closed）。
 * 只检查实际落位的引擎包；未装对应引擎时跳过（引擎存在性由 build-sidecar 断言）。
 * @param {string} sidecarDir - .app 内 sidecar 目录。
 * @param {(command: string, args: readonly string[]) => { status: number | null, stdout?: string, stderr?: string }} [runner]
 * @returns {void}
 */
export function assertBundledLibreOfficeHelperEntitlements(sidecarDir, runner = quiet) {
  for (const engine of ['libreoffice-kit-darwin-arm64', 'libreoffice-kit-darwin-x64']) {
    const engineDir = path.join(sidecarDir, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', engine)
    if (!existsSync(engineDir)) continue
    let checked = 0
    for (const relative of libreOfficeHelperCandidates(engineDir)) {
      const helper = path.join(engineDir, relative)
      if (!existsSync(helper)) continue
      checked += 1
      const result = runner('codesign', ['-d', '--entitlements', ':-', helper])
      const text = `${result.stdout ?? ''}${result.stderr ?? ''}`
      if (result.status !== 0 || !text.includes('com.apple.security.cs.allow-jit')) {
        throw new Error(`LibreOffice helper 缺 allow-jit entitlement（design 25 §3.2）：${helper}`)
      }
    }
    // 引擎包在场却找不到任何已知 helper 名 = 上游又改名了：静默跳过会让 helper 漏签
    // JIT 权限，所以 fail-closed（比运行期 UNO bridge 崩溃便宜）。
    if (checked === 0) {
      throw new Error(
        `LibreOffice 引擎包在场但找不到 helper 可执行文件（${engine}；候选：`
        + `${libreOfficeHelperCandidates(engineDir).join(', ')}，prebuilds.json 的 engine.executable 为准）——`
        + '上游引擎布局变更，先核对 kit 版本再发布（design 25 §3.2）',
      )
    }
  }
}

export function renderInfoPlist(template, values) {
  let rendered = template
  for (const [key, value] of Object.entries(values)) {
    rendered = rendered.split(`__${key}__`).join(value)
  }
  return rendered
}

/** 稳定版 CFBundleVersion 的 final 标记（第 4 段）：恒大于同 base 的 beta 序号。 */
export const STABLE_BUNDLE_SUFFIX = 999999999

/**
 * chamber 版本字符串 → CFBundleVersion（纯函数，单测直测）。
 *
 * 为什么不能只取数字段：Sparkle 用 CFBundleVersion 作 sparkle:version 做版本
 * 比较，若把 X.Y.Z-beta.N 与 X.Y.Z 都映射成 X.Y.Z ⇒ beta.N→final 不提示、
 * beta.N→beta.N+1 也不可区分。
 *
 * 方案（只含点分十进制整数，4 段）：
 *   X.Y.Z-beta.N → X.Y.Z.N        第 4 段 = beta 序号（N 单调递增）
 *   X.Y.Z        → X.Y.Z.999999999 第 4 段 = final 标记（恒大于 beta 序号）
 * 排序：X.Y.Z-beta.N < X.Y.(Z).999999999 < X.Y.(Z+1)-beta.M——Sparkle 对同段数
 * 的整数段做数值比较；beta 序号须 < STABLE_BUNDLE_SUFFIX（超出即 loud，绝不
 * 产出会让 final 被 beta 盖住的映射）。CFBundleShortVersionString 仍是完整
 * 版本字符串（含 -beta.N），展示不受影响。
 */
export function bundleVersionFor(version) {
  const beta = /^([0-9]+)\.([0-9]+)\.([0-9]+)-beta\.([0-9]+)$/.exec(version)
  if (beta !== null) {
    const number = Number(beta[4])
    if (!Number.isSafeInteger(number) || number >= STABLE_BUNDLE_SUFFIX) {
      throw new Error(`无法映射 CFBundleVersion：beta 序号越界（${version}）`)
    }
    return `${beta[1]}.${beta[2]}.${beta[3]}.${number}`
  }
  const stable = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(version)
  if (stable !== null) return `${version}.${STABLE_BUNDLE_SUFFIX}`
  throw new Error(`无法映射 CFBundleVersion：版本必须是 X.Y.Z 或 X.Y.Z-beta.N（got ${version}）`)
}

export function parseBuildSwiftAppArgs(argv) {
  const options = {
    outDir: path.join(macosDir, 'release'),
    config: 'release',
    identity: '-',
    appName: APP_NAME,
    artifactBasename: APP_NAME,
    sidecarDir: path.join(desktopDir, 'release', 'sidecar'),
    moveSidecar: false,
    iconPath: path.join(desktopDir, 'resources', 'icon.icns'),
    webDistDir: checkoutWebDistDir,
    skipBuild: false,
    skipSidecar: false,
    noSign: false,
    signJobs: 1,
    signedLeafBaseline: undefined,
    noZip: false,
    noDmg: false,
    dryRun: false,
    // 期望架构：null = 只断言 .app 与捆绑 node 存在交集（不猜宿主）；
    // 显式值（arm64|x64）时两者都必须包含它。
    arch: null,
    swiftArgs: [],
    // Sparkle：feed 与 EdDSA 公钥由发布腿注入；
    // 缺省空串 = 更新不可用（壳禁用「检查更新…」菜单项，也不向内嵌 sidecar
    // 声明 --native-updater）。
    sparkleFeed: '',
    sparklePublicKey: '',
    // 更新通道的两条 feed URL（design 25，纯用户偏好通道）：稳定 appcast 与滚动
    // beta appcast。所有 native 构建（含 beta 构建）都成对注入；运行期按设置页
    // 开关 / DSH_CHAMBER_UPDATE_CHANNEL 二选一，版本后缀不决定通道。两条都空 =
    // 本构建未注入通道 URL（通道切换不可用，运行期退回 SUFeedURL = 旧构建行为）。
    // 只给一条 = 半配置，dry-run loud；给 URL 对时还要求上面的 Sparkle feed/公钥
    // 已配置（两条通道复用同一更新面）。
    sparkleStableFeed: '',
    sparkleBetaFeed: '',
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`${arg} 缺少取值`)
      return argv[index]
    }
    if (arg === '--out') options.outDir = path.resolve(next())
    else if (arg === '--app-name') options.appName = next()
    else if (arg === '--artifact-basename') options.artifactBasename = next()
    else if (arg === '--config') options.config = next()
    else if (arg === '--identity') options.identity = next()
    else if (arg === '--signed-leaf-baseline') options.signedLeafBaseline = path.resolve(next())
    else if (arg === '--sign-jobs') {
      const jobs = Number(next())
      if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw new Error('--sign-jobs 需要 1 到 8 的整数')
      options.signJobs = jobs
    }
    else if (arg === '--arch') {
      const arch = next()
      if (arch !== 'arm64' && arch !== 'x64') throw new Error(`--arch 只接受 arm64|x64：${arch}`)
      options.arch = arch
    }
    else if (arg === '--sidecar' || arg === '--staged-sidecar') {
      options.sidecarDir = path.resolve(next())
      options.moveSidecar = arg === '--staged-sidecar'
    }
    else if (arg === '--icon') options.iconPath = path.resolve(next())
    else if (arg === '--web-dist') options.webDistDir = path.resolve(next())
    else if (arg === '--skip-build') options.skipBuild = true
    else if (arg === '--skip-web-dist') options.skipWebDist = true
    else if (arg === '--skip-sidecar') options.skipSidecar = true
    else if (arg === '--no-sign') options.noSign = true
    else if (arg === '--no-zip') options.noZip = true
    else if (arg === '--no-dmg') options.noDmg = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--sparkle-feed') options.sparkleFeed = next()
    else if (arg === '--sparkle-public-key') options.sparklePublicKey = next()
    else if (arg === '--sparkle-stable-feed') options.sparkleStableFeed = next()
    else if (arg === '--sparkle-beta-feed') options.sparkleBetaFeed = next()
    else if (arg === '--swift-args') options.swiftArgs = next().split(' ').filter(Boolean)
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

export function assemblePlan(options) {
  const layout = appLayout(options.outDir, options.appName, options.artifactBasename)
  const steps = ['[0] 校验 Swift 快捷键协议生成区']
  steps.push(options.skipBuild
    ? `[1] 复用已有 swift build -c ${options.config} 产物`
    : `[1] swift build -c ${options.config}${options.swiftArgs.length > 0 ? ` ${options.swiftArgs.join(' ')}` : ''}`)
  steps.push(`[2] 组装 ${layout.appDir}（MacOS/ + Resources/ + 本地化 ${LOCALIZATIONS.join('/')}.lproj + Info.plist）`)
  if (options.sparkleFeed !== '' && options.sparklePublicKey !== '') {
    steps.push(`[2b] 嵌入 Sparkle.framework → ${path.join(layout.frameworksDir, 'Sparkle.framework')}`)
  }
  if (options.skipSidecar) steps.push('[3] 跳过 sidecar 拷贝（--skip-sidecar）')
  else if (options.moveSidecar) steps.push(`[3] 移入一次性 sidecar 装配 → ${layout.sidecarDir}`)
  else steps.push(`[3] 拷贝 W-23 sidecar 装配 → ${layout.sidecarDir}`)
  steps.push(options.noSign ? '[4] 跳过签名（--no-sign）' : `[4] 签名（identity=${options.identity}）`)
  if (!options.noZip) steps.push(`[5] zip → ${layout.zipPath}`)
  if (!options.noDmg) steps.push(`[6] dmg → ${layout.dmgPath}（Finder 拖拽布局：背景图 + 图标定位 + /Applications 快捷方式）`)
  return steps
}

/**
 * appcast feed 的通道判定（纯函数，单测直测）：按 feed 末段文件名区分
 * 稳定/beta；其他 .xml 名（本地自定义 feed）返回 null，只做 https/.xml 形状校验。
 */
export function sparkleFeedChannel(feed) {
  if (feed.endsWith('/appcast-swift-beta.xml')) return 'beta'
  if (feed.endsWith('/appcast-swift.xml')) return 'stable'
  return null
}

/**
 * 双通道 feed URL（design 25，纯用户偏好通道）的注入面校验（纯函数，单测直测）：
 * 返回 null = 可接受；返回错误文案 = dry-run 必须 loud。
 *
 * 规则：
 * - --sparkle-stable-feed 与 --sparkle-beta-feed 必须**成对**出现：都缺 = 合法
 *   （本构建未注入通道 URL，运行期退回 SUFeedURL，通道切换不可用，计划行说明）；
 *   只给一条 = 半配置（壳会以为有可切换通道），绝不产出。
 * - 给 URL 对时必须已有 Sparkle 更新面（--sparkle-feed/--sparkle-public-key 成对）：
 *   两条通道复用同一 EdDSA 公钥，没有更新面的通道 URL 只是死配置。
 * - 形状（https / .xml / 通道路径）：stable 必须落在 releases/latest 的
 *   appcast-swift.xml（稳定客户端的唯一解析面）；beta 必须是滚动 tag
 *   （NATIVE_BETA_ROLLING_TAG）的 appcast-swift-beta.xml——版本固定 tag 会让
 *   beta.N 永远看不到 beta.N+1。
 */
export function sparkleChannelFeedsProblem(feed, key, stableFeed, betaFeed) {
  if (stableFeed === '' && betaFeed === '') return null
  if (stableFeed === '' || betaFeed === '') {
    const missing = stableFeed === '' ? '--sparkle-stable-feed' : '--sparkle-beta-feed'
    return '通道 feed URL 必须成对配置：缺 ' + missing
      + '（两条通道 URL 一起注入才有运行期切换；只给一条 = 半配置）'
  }
  if (feed === '' || key === '') {
    return '通道 feed URL（--sparkle-stable-feed/--sparkle-beta-feed）必须与 '
      + '--sparkle-feed/--sparkle-public-key 成对配置（两条通道复用同一 Sparkle 更新面与 EdDSA 公钥）'
  }
  if (!/^https:\/\//.test(stableFeed)) {
    return `--sparkle-stable-feed 必须是 https URL（Sparkle 拒绝明文 feed）：${stableFeed}`
  }
  if (!/\.xml($|[?#])/.test(stableFeed)) {
    return `--sparkle-stable-feed 必须指向 .xml appcast：${stableFeed}`
  }
  if (!stableFeed.endsWith('/releases/latest/download/appcast-swift.xml')) {
    return '稳定 feed 必须是 releases/latest/download/appcast-swift.xml'
      + `（beta 才走滚动 tag ${NATIVE_BETA_ROLLING_TAG}）：${stableFeed}`
  }
  if (!/^https:\/\//.test(betaFeed)) {
    return `--sparkle-beta-feed 必须是 https URL（Sparkle 拒绝明文 feed）：${betaFeed}`
  }
  if (!/\.xml($|[?#])/.test(betaFeed)) {
    return `--sparkle-beta-feed 必须指向 .xml appcast：${betaFeed}`
  }
  if (!betaFeed.endsWith(`/releases/download/${NATIVE_BETA_ROLLING_TAG}/appcast-swift-beta.xml`)) {
    return `beta feed 必须指向滚动 tag ${NATIVE_BETA_ROLLING_TAG}`
      + `（releases/download/${NATIVE_BETA_ROLLING_TAG}/appcast-swift-beta.xml）`
      + `——版本固定 tag 会让 beta.N 永远看不到 beta.N+1：${betaFeed}`
  }
  return null
}

/**
 * web dist 条目的跨侧过滤（纯函数，单测直测）：Windows Electron 的 build.files
 * （packages/desktop/package.json）排除 dist 下任意 .map 文件与 dist/.vite 目录，
 * 装配无条件 cpSync 整棵 dist/web 会随包带出 .vite/manifest.json 与
 * 源码映射等构建内部文件。规则**逐条对齐 Windows Electron**（目录名 .vite 出现在任意
 * 层级 + 任何 .map 文件），不另造第二套规则。relativePath 相对 web dist 根。
 */
/**
 * 装配门检查入口的安装调用和随页面预加载的 scoper 实现标记。
 *
 * 判据与 `assert-scoper-artifact.mjs`（CI 的 build:renderer 后步骤）同源、同标记模块；
 * 差别只在**检查对象**：这里是真正进包的字节（覆盖 release 腿只存在性检查的缺口）。
 * @param {string} webDistDir - .app 内的 dist/web 目录。
 */
export function assertWebDistCarriesScoper(webDistDir) {
  const assetsDir = path.join(webDistDir, 'assets')
  const report = inspectScoperArtifact(assetsDir)
  if (report.entries === 0) {
    throw new Error(
      `装配进的 dist/web 没有可检查的页面入口：${path.join(webDistDir, 'index.html')}`,
    )
  }
  if (report.missing.length > 0) {
    throw new Error(
      `装配进的页面入口和预加载资源缺少 SVG scoper 标记（${report.missing.join('、')}）：${assetsDir}`,
    )
  }
  return report.installer
}

/** Verify the actual input before replacing an app.
 * P2-16: EVERY --web-dist input goes through the build-manifest + typert guard
 * (the old implementation only checked when the resolved path equalled the
 * checkout's packages/desktop/dist/web, so pointing --web-dist at a copy or an
 * alias silently bypassed the freshness proof). The scoper check runs first so
 * a hand-made fixture without page entry markers still reports its real defect;
 * the manifest guard then rejects any unmanifested or stale tree. */
export function verifyWebDistInput(source, { log = console.log } = {}) {
  if (!existsSync(path.join(source, 'index.html'))) {
    throw new Error(`renderer dist/web 缺失或不完整：${path.join(source, 'index.html')}`
      + '——先跑 pnpm run build:renderer；仅局部装配可显式 --skip-web-dist')
  }
  const dir = realpathSync(source)
  assertWebDistCarriesScoper(dir)
  assertPackArtifactsFresh({ mode: 'swift-app', webDistDir: dir, requirePresence: true, log })
  return dir
}

function isWithin(directory, file) {
  const relative = path.relative(directory, file)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}

/** A path inside the previous app is removed by the replacement step. */
function assertAssemblyInputSurvives(source, appDir) {
  if (isWithin(appDir, source)
    || (existsSync(appDir) && existsSync(source) && isWithin(realpathSync(appDir), realpathSync(source)))) {
    throw new Error(`装配输入位于将被替换的 .app 内：${source}。先把输入放在输出 .app 外。`)
  }
}

export function shouldCopyWebDistEntry(relativePath) {
  const normalized = relativePath.split(path.sep).join('/')
  if (normalized === '') return true
  if (normalized.endsWith('.map')) return false
  if (normalized === '.vite' || normalized.startsWith('.vite/')) return false
  if (normalized.includes('/.vite/')) return false
  return true
}

/**
 * --dry-run 的计划报告 + 一致性断言（纯函数：不发命令、不写盘、单测直测）。
 *
 * 输出已解析的 app 布局、精确产物名与 Sparkle 注入面，拒绝不合法的组合：
 * - feed 与公钥必须成对（半配置 = Info.plist 一半有值，壳会误判更新面）；
 * - feed 必须是 https（Sparkle/ATS 都拒绝明文；发布腿的 GitHub URL 天然满足）；
 * - feed 必须指向 .xml appcast；
 * - 通道 URL 形状：appcast-swift-beta.xml 必须落在滚动 tag
 *   （NATIVE_BETA_ROLLING_TAG）上——版本固定 tag 会让 beta.N 看不到 beta.N+1；
 *   appcast-swift.xml 必须落在 releases/latest（稳定客户端的唯一解析面）；
 * - 双通道 feed URL（--sparkle-stable-feed / --sparkle-beta-feed）必须成对：
 *   都缺 = 合法旧构建（运行期退回 SUFeedURL，通道切换不可用，计划行说明）；
 *   只给一条 = FAIL；给 URL 对时还要求 feed/公钥已配置，且形状为
 *   releases/latest 的 stable appcast 与滚动 tag 的 beta appcast
 *   （sparkleChannelFeedsProblem）；
 * - 产物名必须逐字来自 --artifact-basename（发布腿据此上传精确路径）。
 * @returns {{ layout: object, lines: string[] }} 供调用方逐行打印。
 */
export function dryRunPlanReport(options) {
  const layout = appLayout(options.outDir, options.appName, options.artifactBasename)
  const feed = options.sparkleFeed
  const key = options.sparklePublicKey
  const stableFeed = options.sparkleStableFeed
  const betaFeed = options.sparkleBetaFeed
  if ((feed === '') !== (key === '')) {
    throw new Error(
      'dry-run：--sparkle-feed 与 --sparkle-public-key 必须成对配置'
      + `（feed=${feed === '' ? '(空)' : feed}，publicKey=${key === '' ? '(空)' : '(已配置)'}）`,
    )
  }
  if (feed !== '' && !/^https:\/\//.test(feed)) {
    throw new Error(`dry-run：--sparkle-feed 必须是 https URL（Sparkle 拒绝明文 feed）：${feed}`)
  }
  if (feed !== '' && !/\.xml($|[?#])/.test(feed)) {
    throw new Error(`dry-run：--sparkle-feed 必须指向 .xml appcast：${feed}`)
  }
  // 通道 URL 形状：稳定 = releases/latest；beta = 滚动 tag 的 asset。
  const channel = sparkleFeedChannel(feed)
  if (channel === 'beta'
    && !feed.endsWith(`/releases/download/${NATIVE_BETA_ROLLING_TAG}/appcast-swift-beta.xml`)) {
    throw new Error(
      `dry-run：beta feed 必须指向滚动 tag ${NATIVE_BETA_ROLLING_TAG}`
      + `（releases/download/${NATIVE_BETA_ROLLING_TAG}/appcast-swift-beta.xml）——`
      + `版本固定 tag 会让 beta.N 永远看不到 beta.N+1：${feed}`,
    )
  }
  if (channel === 'stable' && !feed.endsWith('/releases/latest/download/appcast-swift.xml')) {
    throw new Error(
      `dry-run：稳定 feed 必须是 releases/latest/download/appcast-swift.xml`
      + `（beta 才走滚动 tag ${NATIVE_BETA_ROLLING_TAG}）：${feed}`,
    )
  }
  // 双通道：两条通道 URL 一起注入才有运行期切换（只给一条 = 壳误以为有可切换
  // 通道）；URL 对依赖 Sparkle 更新面成对；形状规则见纯函数（单测直测）。
  const channelFeedsProblem = sparkleChannelFeedsProblem(feed, key, stableFeed, betaFeed)
  if (channelFeedsProblem !== null) {
    throw new Error('dry-run：' + channelFeedsProblem)
  }
  for (const [kind, file] of [['zip', layout.zipPath], ['dmg', layout.dmgPath]]) {
    if (path.dirname(file) !== layout.outDir || path.basename(file) !== `${options.artifactBasename}.${kind}`) {
      throw new Error(`dry-run：${kind} 产物路径与 --artifact-basename 不一致：${file}`)
    }
  }
  // 图标缺件必须 fail closed（历史纪律 G38：旧 Electron macOS 打包缺 mac.icon
  // 同样是 fatal）；dry-run 是 CI 的计划校验面，计划不合法直接抛。
  if (!existsSync(options.iconPath)) {
    throw new Error(`dry-run：缺少图标（${options.iconPath}）——缺图标不可交付（G38 fail-closed；先补齐 packages/desktop/resources/icon.icns 或用 --icon 指定）`)
  }
  // 声明面与资源面同源。CFBundleLocalizations 声明了却缺 .lproj（或反之）
  // 会让 Bundle 的本地化解析静默回退 DevelopmentRegion；dry-run 是计划校验面，
  // 这里就把 Info.plist.template 的声明与 LOCALIZATIONS 钉在一起（资源断言在装配腿）。
  const declaredLocalizations = plistLocalizations(
    readFileSync(path.join(macosDir, 'Info.plist.template'), 'utf8'))
  if (declaredLocalizations === null) {
    throw new Error('dry-run：Info.plist.template 缺 CFBundleLocalizations（声明面必须与本地化资源集同源）')
  }
  if (declaredLocalizations.join(',') !== LOCALIZATIONS.join(',')) {
    throw new Error('dry-run：CFBundleLocalizations=' + declaredLocalizations.join('/')
      + ' 与本地化资源集 ' + LOCALIZATIONS.join('/') + ' 不一致')
  }
  const localizationSource = resourceBundleResourcesDir(path.join(buildOutputDir(options.config), RESOURCE_BUNDLE_NAME))
  const lines = [
    `app=${layout.appDir}`,
    `可执行=${layout.executable}`,
    `sidecar=${options.sidecarDir}（${existsSync(options.sidecarDir) ? '存在' : '缺失'}）`,
    // 单 Node 裁决：计划的证据面必须直说「唯一 Node 在 payload 里」与 office 资产。
    `payload-node=${payloadNodePath(options.sidecarDir)}（${existsSync(payloadNodePath(options.sidecarDir)) ? '就绪' : '缺失（先 prepare payload + build:sidecar）'}）`,
    `office-skills=${path.join(options.sidecarDir, 'office-skills')}（${existsSync(path.join(options.sidecarDir, 'office-skills', 'office', 'SKILL.md')) ? '就绪' : '缺失（先 prepare:office-assets）'}）`,
    options.skipWebDist
      ? 'web-dist=（--skip-web-dist 跳过）'
      : `web-dist=${options.webDistDir}（${existsSync(path.join(options.webDistDir, 'index.html')) ? '就绪' : '缺失'}）`,
    `icon=${options.iconPath}（就绪）`,
    // --dry-run 也打印将写入的本地化路径（含 SwiftPM 源是否已构建），
    // 让 CI 的 packaging dry run 能直接核对 Bundle.main 解析层的确切落点。
    ...LOCALIZATION_FILES.map((file) => {
      const label = path.basename(file) === 'Localizable.strings' ? path.dirname(file) : file
      const ready = existsSync(path.join(localizationSource, file))
      return `i18n=${label} → ${path.join(layout.localizationsDir, file)}（源 ${ready ? '就绪' : '待构建'}）`
    }),
    options.noZip ? 'zip=（--no-zip 跳过）' : `zip=${layout.zipPath}`,
    options.noDmg ? 'dmg=（--no-dmg 跳过）' : `dmg=${layout.dmgPath}`,
    feed === ''
      ? 'sparkle=未配置（更新不可用）'
      : `sparkle-feed=${feed}；--sparkle-public-key=已配置（值不回显）`,
    feed === ''
      ? 'sparkle-channel=（未配置）'
      : channel === 'beta'
        ? `sparkle-channel=beta（滚动 tag ${NATIVE_BETA_ROLLING_TAG}：beta.N 能发现 beta.N+1）`
        : channel === 'stable'
          ? 'sparkle-channel=stable（releases/latest）'
          : 'sparkle-channel=（未识别 appcast 名；仅做 https/.xml 形状校验）',
    stableFeed === '' && betaFeed === ''
      ? 'sparkle-channels=（未注入 stable/beta 通道 URL：运行期通道切换不可用，退回 SUFeedURL（旧构建）；更新面照常可用）'
      : `sparkle-channels：stable=${stableFeed}；beta=${betaFeed}（stable/beta 两种构建都注入，运行期按偏好二选一）`,
    `app-name=${options.appName}；artifact-basename=${options.artifactBasename}`,
  ]
  return { layout, lines }
}

function run(command, args, io, cwd) {
  io.log(`  $ ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    shell: false,
    // SwiftPM 需要 Package.swift 所在目录——脚本可从仓库根调用（依赖调用方
    // cwd = macos/ 时从根跑会 "Could not find Package.swift"）。
    ...(cwd !== undefined ? { cwd } : {}),
  })
  if (result.error) throw new Error(`${command} 启动失败：${result.error.message}`)
  if (result.status !== 0) throw new Error(`${command} 失败（exit ${result.status}）`)
}

function quiet(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', shell: false })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/** Drain active leaf signatures before propagating a failure to the bundle signer. */
export async function signMachOFiles(files, jobs, sign) {
  let next = 0
  let failure
  const worker = async () => {
    while (failure === undefined && next < files.length) {
      const file = files[next++]
      try { await sign(file) } catch (error) { failure ??= error ?? new Error('codesign failed') }
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, files.length) }, worker))
  if (failure !== undefined) throw failure
}

function signFile(args, io) {
  io.log('  $ codesign ' + args.join(' '))
  return new Promise((resolve, reject) => {
    const child = spawn('codesign', args, { stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (status, signal) => {
      if (status === 0) resolve()
      else reject(new Error(`codesign ${args.at(-1)} 失败（${status ?? signal}）`))
    })
  })
}

/** Mach-O magic（thin 32/64 + fat 32/64，大小端各一）——嵌套原生模块（.node/dylib）识别。 */
const MACHO_MAGICS = new Set([
  0xfeedface, 0xfeedfacf, // MH_MAGIC / MH_MAGIC_64（大端）
  0xcefaedfe, 0xcffaedfe, // MH_CIGAM / MH_CIGAM_64（小端）
  0xcafebabe, 0xbebafeca, // FAT_MAGIC / FAT_CIGAM
  0xcafebabf, 0xbfbafeca, // FAT_MAGIC_64 / FAT_CIGAM_64（漏判会让 64 位胖文件逃避嵌套签名）
])

/** 读 4 字节判定是否 Mach-O（导出以便单测；读失败 → false）。 */
export function isMachO(file) {
  try {
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(4)
      const read = readSync(fd, buffer, 0, 4, 0)
      if (read < 4) return false
      return MACHO_MAGICS.has(buffer.readUInt32BE(0))
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

/** 递归找出目录下所有 Mach-O 文件（跳过符号链接；导出以便单测）。 */
/** 找出 .app 内部的嵌套 bundle（framework/xpc/app/bundle），最深者在前。
 *  codesign 只会自动封存它认识的嵌套位置；framework 里的 Updater.app /
 *  XPCServices/*.xpc 必须**先于**所属 framework 单独签名，否则主签名后
 *  codesign --verify 会报 unsealed contents present in the root directory
 *  of an embedded framework（Sparkle 嵌入实测）。 */
/** 找出 rootDir 下指向自身之外的符号链接（绝对目标或 .. 逃逸）；fail-closed
 *  用词：bundle 内不得含逃出自身的链接（AGENTS.md「Before changing the Swift
 *  native shell」）。纯函数，单测直测。 */
export function findEscapingSymlinks(rootDir) {
  const escaping = []
  const walk = (dir, depth) => {
    if (depth > 12) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        const target = readlinkSync(full)
        const resolved = path.resolve(dir, target)
        if (path.isAbsolute(target) || !resolved.startsWith(rootDir + path.sep)) {
          escaping.push(path.relative(rootDir, full) + ' -> ' + target)
        }
        continue
      }
      if (entry.isDirectory()) walk(full, depth + 1)
    }
  }
  walk(rootDir, 0)
  return escaping
}
export function findNestedBundles(rootDir) {
  const found = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      throw new Error(`无法读取待枚举目录（嵌套 bundle 签名前置）：${dir}——` +
        (error instanceof Error ? error.message : String(error)))
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      // 只签真正的**代码** bundle：framework / xpc / app。SwiftPM 的
      // RESOURCE_BUNDLE（DSHChamber_DSHChamber.bundle）是纯资源目录、
      // 没有 Info.plist，交给它签会得到 "bundle format unrecognized"；
      // 该目录由主 app 的签名封存，历来不需要单独签）。
      if (/\.(framework|xpc|app)$/.test(entry.name)) {
        found.push(full)
        // 继续下潜：framework 里还有 Updater.app / XPCServices/*.xpc。
        walk(full)
      } else {
        walk(full)
      }
    }
  }
  walk(rootDir)
  // 最深者先签（先内后外）。
  return found.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length)
}
export function findNestedMachOFiles(rootDir) {
  const found = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      // fail closed：枚举不到嵌套 Mach-O 时若静默 return，
      // 主签名仍会通过，未签名的 .node/可执行模块被「deep」校验放过，公证才炸。
      throw new Error(
        `无法读取待枚举目录（嵌套 Mach-O 签名前置）：${dir}——`
        + (error instanceof Error ? error.message : String(error)),
      )
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && isMachO(full)) {
        found.push(full)
      }
    }
  }
  walk(rootDir)
  return found.sort()
}

/**
 * codesign argv（纯函数，build-swift-app.test.mjs 直测——hardened 分支不得错序：
 * `--options runtime` 被插到 `--sign` 与 identity 之间，codesign 会把 `--options`
 * 当成 identity 报 "--options: no identity found"）。规则：所有选项先于
 * `--sign <identity>`；ad-hoc（identity === '-'）不带 hardened runtime 与
 * 时间戳；Developer ID 带 `--options runtime --timestamp`
 * （公证需要安全时间戳；离线 ad-hoc 才用 none）。
 */
export function codesignArgs(options, target, entitlements) {
  const hardened = options.identity !== '-'
  const args = ['--force']
  if (!hardened) args.push('--timestamp=none')
  if (hardened) args.push('--options', 'runtime', '--timestamp')
  args.push('--sign', options.identity)
  if (typeof entitlements === 'string' && entitlements.length > 0) {
    args.push('--entitlements', entitlements)
  }
  args.push(target)
  return args
}

/** lipo -archs stdout → 架构集合（导出以便单测；x86_64/arm64e 归一化）。 */
export function parseLipoArchs(stdout, { normalize = true } = {}) {
  const text = String(stdout)
  const marker = 'architecture:'
  // lipo 对 thin 文件打印 "Non-fat file: … is architecture: arm64"。
  const payload = text.includes(marker) ? text.slice(text.lastIndexOf(marker) + marker.length) : text
  const slices = payload.trim().split(/\s+/).filter(Boolean)
  return [...new Set(normalize ? slices.map(normalizeMachOArch) : slices)]
}

function normalizeMachOArch(arch) {
  return arch === 'x86_64' ? 'x64' : arch === 'arm64e' ? 'arm64' : arch
}

/**
 * 读取 Mach-O 文件的架构集合（lipo -archs）。失败一律 throw（fail closed）：
 * 一个 lipo 读不动的「可执行」正是需要拦下的产物。
 */
export function machOArchs(file, options) {
  if (!existsSync(file)) throw new Error(`缺少可执行文件：${file}`)
  const result = quiet('lipo', ['-archs', file])
  if (result.status !== 0) {
    throw new Error(`无法读取架构（lipo -archs exit ${result.status}）：${file}——${(result.stderr || result.stdout).trim()}`)
  }
  const archs = parseLipoArchs(result.stdout, options)
  if (archs.length === 0) throw new Error(`lipo 未报告任何架构：${file}`)
  return archs
}

/**
 * DMG 的实现（卷内容 + Finder 布局 + 产物校验）已收敛到 macos/scripts/dmg.mjs
 * —— 本地装配腿与 release.yml 正式腿共用同一份实现与同一张背景图。
 * 这里只把纯函数面转发出去，供单测与发布腿按同一锚点断言。
 */
export {
  createStyledDmg,
  dmgConvertArgs,
  dmgCreateArgs,
  finderLayoutScript,
  stageDmgVolume,
  verifyDmgLayout,
  dsStoreBlobs,
  dsStoreIlocEntries,
  parseBinaryPlist,
  dmgLayoutFacts,
  assertDmgLayoutFacts,
  dsStoreHasIlocEntry,
  DMG_ICON_SIZE,
  DMG_WINDOW,
  DMG_WINDOW_ORIGIN,
} from './dmg.mjs'

/**
 * 装配主流程。
 *
 * `deps` 是**执行器注入缝**（单测用）：DMG 的 Finder 布局步会挂载可写卷、驱动
 * Finder 并弹出带背景图的窗口——测试没有理由真造 DMG、占用屏幕。把
 * createStyledDmg 作为依赖注入后，build-swift-app.test.mjs 能断言「执行器拿到的
 * 是最终 .app / 卷名 / 精确产物路径」「步骤顺序」与「失败必须 loud 冒泡」，而
 * 纯解析器用例覆盖不到的正是这一步的**执行**。生产调用（CLI / release.yml）
 * 不传 deps，取真实实现。
 */
export async function runBuildSwiftApp(
  options,
  io = { log: console.log, error: console.error },
  deps = {},
) {
  const layout = appLayout(options.outDir, options.appName, options.artifactBasename)
  if (options.moveSidecar && !options.skipSidecar &&
      (path.dirname(options.sidecarDir) !== options.outDir || options.sidecarDir === layout.appDir)) {
    throw new Error(`--staged-sidecar 必须是输出目录中与 .app 并列的一次性装配目录：${options.sidecarDir}`)
  }
  for (const step of assemblePlan(options)) io.log(`  ${step}`)

  const templatePath = path.join(macosDir, 'Info.plist.template')
  const entitlements = path.join(macosDir, 'entitlements.plist')
  const nodeEntitlements = path.join(macosDir, 'entitlements.node.plist')
  const jitEntitlements = path.join(macosDir, 'entitlements.jit.plist')
  if (!existsSync(templatePath)) throw new Error(`缺少 Info.plist 模板：${templatePath}`)
  for (const file of [entitlements, nodeEntitlements, jitEntitlements]) {
    if (!existsSync(file)) throw new Error(`缺少 entitlements：${file}`)
  }

  const outputDir = buildOutputDir(options.config)
  const binarySource = path.join(outputDir, MODULE_NAME)
  const bundleSource = path.join(outputDir, RESOURCE_BUNDLE_NAME)

  if (options.dryRun) {
    // 不写盘，但把完整计划（路径/产物名/feed 配对）打印出来并做一致性断言；
    // 计划不合法（feed 半配置、非 https、产物名与 --artifact-basename 不符）直接抛。
    const plan = dryRunPlanReport(options)
    io.log(`[build-swift-app] dry-run：模板/entitlements 就绪；二进制 ${binarySource}（${existsSync(binarySource) ? '存在' : '待构建'}）`)
    for (const line of plan.lines) io.log(`[build-swift-app] dry-run：${line}`)
    io.log(`[build-swift-app] dry-run：计划校验通过（app-name=${options.appName}，artifact-basename=${options.artifactBasename}）`)
    return { dryRun: true, layout: plan.layout, plan: plan.lines }
  }

  if (!options.skipSidecar) {
    if (!existsSync(options.sidecarDir)) {
      throw new Error(`缺少 W-23 sidecar 装配目录：${options.sidecarDir}（先跑 build:sidecar，或用 --skip-sidecar）`)
    }
    assertAssemblyInputSurvives(options.sidecarDir, layout.appDir)
  }
  let webDistInput
  if (!options.skipWebDist) {
    assertAssemblyInputSurvives(options.webDistDir, layout.appDir)
    webDistInput = verifyWebDistInput(options.webDistDir, { log: io.log })
  }

  run(process.execPath, [path.join(desktopDir, 'scripts', 'sync-shortcut-protocol.mjs'), '--check'], io, repoRoot)
  const expectedBridgeShim = readFileSync(BRIDGE_SHIM_SOURCE)

  // 1. swift build。
  if (!options.skipBuild) {
    // 链接期带上 @executable_path/../Frameworks 的 rpath：装配态内嵌的 Sparkle
    // 靠它被 dyld 找到（dev 态该路径不存在，无副作用）。
    run('swift', ['build', '-c', options.config, ...options.swiftArgs,
      '-Xlinker', '-rpath', '-Xlinker', '@executable_path/../Frameworks'], io, macosDir)
  }
  if (!existsSync(binarySource)) {
    throw new Error(`缺少可执行产物：${binarySource}（先跑 swift build -c ${options.config}）`)
  }
  if (!existsSync(bundleSource)) {
    throw new Error(`缺少 SwiftPM 资源包：${bundleSource}（bridge-shim 等资源随 Package.swift resources 生成）`)
  }
  const bundleResources = resourceBundleResourcesDir(bundleSource)
  assertBridgeShimMatches(bundleResources, expectedBridgeShim)
  assertLocalizationsPresent(bundleResources, bundleResources)

  // 2. 组装。
  rmSync(layout.appDir, { recursive: true, force: true })
  mkdirSync(layout.macOsDir, { recursive: true })
  mkdirSync(layout.resourcesDir, { recursive: true })
  copyFileClone(binarySource, layout.executable)
  chmodSync(layout.executable, 0o755)
  if (bundleResources !== bundleSource) {
    io.log(`[build-swift-app] SwiftPM 资源包为 swiftbuild 形态（${path.relative(macosDir, bundleSource)}/Contents/Resources）——按扁平形态装配`)
  }
  cpSync(bundleResources, layout.resourceBundle, { recursive: true })
  assertBridgeShimMatches(layout.resourceBundle, expectedBridgeShim)

  // 本地化资源平移。SwiftPM 资源包里的 .lproj 只服务 Bundle.module；原生面
  // 的 Bundle.main 与系统框架都按 **Contents/Resources/<lang>.lproj** 解析，故
  // 必须在这个解析层各留一份。顺序 = 断言源 → 拷贝 → 断言目标：两处都带每个缺失
  // 文件的精确路径 loud，绝不产出「zh 系统静默回退英文」的次品。
  for (const locale of LOCALIZATIONS) {
    const destination = localizationDir(layout.resourcesDir, locale)
    rmSync(destination, { recursive: true, force: true })
    cpSync(localizationDir(bundleResources, locale), destination, { recursive: true })
  }
  assertLocalizationsPresent(layout.resourcesDir, bundleResources)
  // 验证两类文案与源逐字节相等、可由 plutil 解析，且麦克风用途说明非空。
  assertLocalizationsContent(bundleResources, layout.resourcesDir)
  io.log('[build-swift-app] 本地化 → ' + LOCALIZATION_FILES
    .map((file) => path.join(layout.resourcesDir, file)).join('、'))

  const desktopPkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'))
  const version = typeof desktopPkg.version === 'string' ? desktopPkg.version : '0.0.0'
  // CFBundleVersion 必须让 beta.N、beta.N+1 与同 base 的 final 彼此可区分
  // （Sparkle 以它作 sparkle:version 比较）；映射与理由见 bundleVersionFor。
  const bundleVersion = bundleVersionFor(version)
  const plist = renderInfoPlist(readFileSync(templatePath, 'utf8'), {
    VERSION: version,
    BUNDLE_VERSION: bundleVersion,
    // 空串 = 更新不可用（AppUpdater 把空值判为未配置）；两键任一为空都不算配置。
    SPARKLE_FEED_URL: options.sparkleFeed,
    SPARKLE_PUBLIC_ED_KEY: options.sparklePublicKey,
    // 更新通道入口（纯用户偏好）：两条 URL 一起注入才有运行期切换；空串 = 未
    // 注入（AppUpdater 把空/非法值判为通道切换不可用，设置页开关禁用并给原因）。
    // SUFeedURL 保持发布链烤值，是两条通道 URL 都缺失时的回退。
    SPARKLE_STABLE_FEED_URL: options.sparkleStableFeed,
    SPARKLE_BETA_FEED_URL: options.sparkleBetaFeed,
  })
  writeFileSync(layout.infoPlist, plist)
  const lint = quiet('plutil', ['-lint', layout.infoPlist])
  if (lint.status !== 0) throw new Error(`Info.plist 非法：${lint.stdout}${lint.stderr}`)
  assertMicrophoneUsageDescription(layout.infoPlist)
  io.log(`[build-swift-app] Info.plist（version=${version}）→ ${layout.infoPlist}`)

  // 图标缺件必须 fail closed（历史纪律 G38：旧 Electron macOS 打包缺 mac.icon
  // 同样致命）；装配只警告并继续会产出无图标 .app。发布腿永远拿不到「带默认图标」的次品。
  if (!existsSync(options.iconPath)) {
    throw new Error(
      `缺少图标：${options.iconPath}——缺图标不可交付（G38 fail-closed）；`
      + '先补齐 packages/desktop/resources/icon.icns 或用 --icon <path> 指定',
    )
  }
  copyFileClone(options.iconPath, layout.icon)
  io.log(`[build-swift-app] icon.icns → ${layout.icon}`)

  // 3. sidecar（装配产物）。
  if (options.skipSidecar) {
    io.log('[build-swift-app] 跳过 sidecar 拷贝（--skip-sidecar）')
  } else if (existsSync(options.sidecarDir)) {
    const placementStarted = performance.now()
    if (options.moveSidecar) {
      if (!lstatSync(options.sidecarDir).isDirectory()) throw new Error(`暂存 sidecar 不是实体目录：${options.sidecarDir}`)
    } else {
      copyTree(options.sidecarDir, layout.sidecarDir)
    }
    // Resolve absolute internal links before the disposable tree moves. The
    // regular copy route normalizes the destination and preserves the input.
    const normalizedLinks = normalizeSymlinks(options.moveSidecar ? options.sidecarDir : layout.sidecarDir)
    if (options.moveSidecar) renameSync(options.sidecarDir, layout.sidecarDir)
    io.log(`[release-timing] sidecar_place_ms=${Math.round(performance.now() - placementStarted)} mode=${options.moveSidecar ? 'rename' : 'copy'}`)
    if (normalizedLinks > 0) {
      io.log(`[build-swift-app] 符号链接归一化 ${normalizedLinks} 处（树外链接实体化 / 树内相对链接改写，bundle 自包含）`)
    }
    io.log(`[build-swift-app] sidecar → ${layout.sidecarDir}`)
    // 前置断言（build:sidecar 已保证，这里防手工/外部装配目录带回旧布局）：
    // 单 Node 裁决后装配里唯一的 Node 在 primary-runtime payload 内（不重命名）；
    // 顶层的 `node` / `dsh-chamber-helper` 都是旧布局死重——它们会让 .app 带上
    // 运行时不再解析的二进制，而 build-sidecar 的迁移清理只覆盖它自己的装配目录。
    const { readdirSync } = await import('node:fs')
    for (const entry of readdirSync(layout.sidecarDir)) {
      if (entry === 'node' || entry === 'node.exe' || entry === 'dsh-chamber-helper') {
        throw new Error(
          `sidecar 顶层不得出现 node/node.exe/dsh-chamber-helper 旧布局条目（单 Node 裁决：唯一 Node 在 `
          + `primary-runtime/dependencies/node/bin/node）：发现 '${entry}'`,
        )
      }
    }
    for (const file of [path.join(layout.sidecarDir, 'sidecar.js'), path.join(layout.sidecarDir, 'local-host-launcher.js')]) {
      if (!existsSync(file)) {
        throw new Error(`sidecar 装配目录缺少 ${path.basename(file)}：${layout.sidecarDir}`)
      }
    }
    // 缺 payload Node 时 runtime 会静默回落 PATH 上的系统 node——签名与打包
    // 都会成功，但发布物的运行时依赖构建机环境。存在性与可执行位必须在这里
    // fail closed（--skip-sidecar/--dry-run 才允许缺位）。
    const payloadNode = payloadNodePath(layout.sidecarDir)
    if (!existsSync(payloadNode)) {
      throw new Error(
        `sidecar 装配目录缺 payload Node：${payloadNode}`
        + '（先跑 prepare-python-payload --with-node 与 build:sidecar --require-node，或用 --skip-sidecar）',
      )
    }
    const nodeStat = statSync(payloadNode)
    if (!nodeStat.isFile()) {
      throw new Error(`payload node 不是常规文件：${payloadNode}`)
    }
    if ((nodeStat.mode & 0o111) === 0) {
      throw new Error(`payload node 没有可执行位：${payloadNode}（mode ${(nodeStat.mode & 0o777).toString(8)}）`)
    }
    // office 技能资产与 payload 平级：装配面必须带齐清单文件（完整核对由
    // prepare-office-assets --verify / build:sidecar --require-office-assets 负责；
    // 这里断结构锚点，防手工装配目录漏拷整棵 office-skills）。
    const officeSkills = path.join(layout.sidecarDir, 'office-skills')
    const missingOfficeAssets = OFFICE_SKILL_FILES.filter(
      (relative) => !existsSync(path.join(officeSkills, relative)),
    )
    if (missingOfficeAssets.length > 0) {
      throw new Error(
        `sidecar 装配目录缺 office 技能资产：${missingOfficeAssets.join(', ')}`
        + '（先跑 prepare-office-assets 与 build:sidecar --require-office-assets）',
      )
    }
    // 版本相等（fail-closed）：sidecar/package.json version 与壳版本同源，
    // 运行时把它当 shellVersion（override/activation journal 的判别基准）却从不
    // 比较——复用旧 sidecar 目录造成的漂移只能在装配期拦下。
    assertSidecarVersionMatchesShell(layout.sidecarDir, version)
    io.log(`[build-swift-app] sidecar package.json version=${version}（与壳版本一致）`)
  } else {
    throw new Error(`缺少 W-23 sidecar 装配目录：${options.sidecarDir}（先跑 build:sidecar，或用 --skip-sidecar）`)
  }
  // build-sidecar 缺省 darwin-arm64，而 swift build 跟随宿主架构；
  // 两者不一致的 .app 能签名、能打包，直到运行时才崩。lipo 读两边架构：必须
  // 存在交集；显式 --arch 时两边都必须包含它（.app 可执行不存在/非 Mach-O 也
  // 在这里 loud，不留给 codesign 的模糊报错）。
  const appSlices = machOArchs(layout.executable, { normalize: false })
  const appArchs = appSlices.map(normalizeMachOArch)
  if (options.arch !== null && !appArchs.includes(options.arch)) {
    throw new Error(`.app 可执行架构不含 ${options.arch}：${layout.executable}（实际 ${appArchs.join('/')}）`)
  }
  if (!options.skipSidecar) {
    // 单 Node 裁决：架构比对的对象是 payload 内的唯一 Node（不再是顶层 helper）。
    const nodeArchs = machOArchs(payloadNodePath(layout.sidecarDir))
    if (options.arch !== null && !nodeArchs.includes(options.arch)) {
      throw new Error(`payload node 架构不含 ${options.arch}：实际 ${nodeArchs.join('/')}`)
    }
    if (!appArchs.some((arch) => nodeArchs.includes(arch))) {
      throw new Error(
        `.app 可执行与 payload node 架构无交集（.app ${appArchs.join('/')} ≠ node ${nodeArchs.join('/')}）`
        + '——swift build 的宿主架构与 payload 目标架构（--target mac-<arch>）必须一致',
      )
    }
  }
  if (webDistInput === undefined) {
    io.log('[build-swift-app] 跳过 renderer dist/web 拷贝（--skip-web-dist）')
  } else {
    // 过滤规则与 Windows Electron 的 build.files 逐条对齐（no *.map / no .vite）——
    // 过滤是跨侧对称契约，不是「少拷几个文件」：.vite/manifest.json 与源码映射
    // 属构建内部文件，不得随 .app 分发（Windows Electron 侧同样不打进 asar）。
    cpSync(webDistInput, layout.webDist, {
      recursive: true,
      filter: (source) => source === webDistInput
        || shouldCopyWebDistEntry(path.relative(webDistInput, source)),
    })
    // **装配后**对已拷入的字节断言 scoper 标记。Swift 侧
    // 若没有标记门（只断 index.html），「构建把 scoper 摇掉」的空壳可以装进
    // .app 并发布——切源白屏就回来了。缺标记即 throw（提示先跑 build:renderer）。
    assertWebDistCarriesScoper(layout.webDist)
    io.log(`[build-swift-app] renderer dist/web → ${layout.webDist}（过滤 *.map 与 .vite/，与 Windows Electron build.files 对齐；已断言 scoper 标记）`)
  }

  // 3b. 嵌入 Sparkle.framework：必须在签名之前——
  //     嵌套框架先于主签名，否则 codesign --verify --deep 会报未密封。
  embedSparkle(layout, options, io, appSlices, deps.findSparkleFramework)

  // 4. 签名（嵌套先于主签名）。argv 由 codesignArgs 单源生成（顺序由
  //    build-swift-app.test.mjs 的 argv 断言锁定）。
  if (options.noSign) {
    io.log('[build-swift-app] 跳过签名（--no-sign）')
  } else {
    // 嵌套原生代码必须先签（公证要求 app 内所有 Mach-O 都已签名）：
    // payload 内的唯一 Node + vendor/dsh/node_modules 下的 .node/dylib。Resources
    // 不是 codesign 的「已知嵌套位置」，不会被主签名自动覆盖。
    const nested = findNestedMachOFiles(layout.appDir).filter(
      (file) => file !== layout.executable,
    )
    const nestedBundles = findNestedBundles(layout.appDir)
    const leafSignStarted = Date.now()
    const entitlementsForLeaf = (file) => {
      // 两类二进制例外，其余嵌套原生模块（.node/dylib）一律裸 hardened runtime：
      // ① payload Node：JIT + 可写可执行内存（V8）；② LibreOffice kit 原生 helper：
      // 仅 allow-jit（LibreOffice C++/binary UNO bridge 运行期生成机器码；上游 desktop
      // 同样只给 helper jit-entitlements.plist）。判定 = 精确路径匹配，不靠基名猜测，
      // 避免 vendor 树里同名文件误得权限。
      return isBundledPayloadNode(file, layout.sidecarDir)
        ? nodeEntitlements
        : isBundledLibreOfficeHelper(file, layout.sidecarDir) ? jitEntitlements : undefined
    }
    // codesign can seal a bundle when given its executable. Serialize bundle
    // members so it never scans a sibling's temporary signature file. Hard
    // links also share writable bytes and stay on the serial path.
    const independent = []
    for (const file of nested) {
      if (statSync(file).nlink === 1 && !nestedBundles.some(bundle => file.startsWith(bundle + path.sep))) {
        independent.push(file)
      }
      else run('codesign', codesignArgs(options, file, entitlementsForLeaf(file)), io)
    }
    let reusedLeaves = 0
    await signMachOFiles(independent, options.signJobs ?? 1, (file) => {
      const entitlements = entitlementsForLeaf(file)
      const signArgs = codesignArgs(options, file, entitlements)
      if (options.signedLeafBaseline && entitlements) {
        const result = reuseSignedLeaf({
          archive: options.signedLeafBaseline, appDir: layout.appDir, signArgs, identity: options.identity,
        })
        io.log(`[build-swift-app] signature baseline ${path.basename(file)}: ${result}`)
        if (result === 'reused') {
          reusedLeaves += 1
          return
        }
      }
      return signFile(signArgs, io)
    })
    if (nested.length > 0) {
      io.log(`[build-swift-app] 嵌套 Mach-O 已签名 ${nested.length} 个（含 payload node、LibreOffice helper 与 .node 原生模块）`)
      io.log(`[release-timing] leaf_codesign_ms=${Date.now() - leafSignStarted} files=${nested.length} jobs=${options.signJobs ?? 1} reused=${reusedLeaves}`)
    }
    // helper 的 JIT 权限是引擎可用性的前置：签完立即核验，缺失 fail-closed。
    assertBundledLibreOfficeHelperEntitlements(layout.sidecarDir)
    // 嵌套 bundle（Sparkle.framework 及其 Updater.app / XPCServices）：必须按
    // 由深到浅单独签名——只签内部可执行文件不产生 framework 自己的封存，
    // 主签名后 --verify 会报 unsealed contents（Sparkle 嵌入实测）。
    for (const bundle of nestedBundles) {
      run('codesign', codesignArgs(options, bundle), io)
    }
    if (nestedBundles.length > 0) {
      io.log(`[build-swift-app] 嵌套 bundle 已签名 ${nestedBundles.length} 个（由深到浅）`)
    }
    run('codesign', codesignArgs(options, layout.appDir, entitlements), io)
    const verify = quiet('codesign', ['--verify', '--deep', '--strict', layout.appDir])
    if (verify.status !== 0) {
      throw new Error(`签名校验失败：${verify.stderr || verify.stdout}`)
    }
    io.log('[build-swift-app] codesign 校验通过')
  }

  // 5/6. 分发产物。路径 = artifactBasename + .zip/.dmg（精确路径，永不 glob）：
  // 复用输出目录时旧版本的归档会与新版本并存，发布腿必须只上传这两个精确路径
  if (!options.noZip) {
    rmSync(layout.zipPath, { force: true })
    run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', layout.appDir, layout.zipPath], io)
  }
  if (!options.noDmg) {
    // 卷内容 = .app + /Applications 快捷方式
    // **+ Finder 拖拽布局**（背景箭头 + 图标定位，写进卷内 .DS_Store）。
    // 卷名/布局/背景资产全部由 dmg.mjs 单源；产出后立刻做产物级校验（挂载断言
    // .DS_Store/.background/快捷方式），失败 loud——绝不发没有提示的 DMG。
    const createDmg = deps.createStyledDmg ?? createStyledDmg
    createDmg({
      appDir: layout.appDir,
      appName: options.appName,
      outPath: layout.dmgPath,
      io,
    })
  }

  const size = statSync(layout.executable).size
  io.log(`[build-swift-app] 完成：${layout.appDir}（可执行 ${(size / 1024 / 1024).toFixed(1)}MB）`)
  return { dryRun: false, layout, version }
}

if (isCliEntry(import.meta.url)) {
  await runCliTool({
    label: 'build-swift-app',
    usage: [
      '用法：build-swift-app.mjs [--out <dir>] [--config release] [--identity <id>|-] [--sign-jobs <1..8>]',
      '       [--signed-leaf-baseline <已发布的原生 ZIP>]',
      '       [--app-name <name>] [--artifact-basename <name>] [--arch arm64|x64]',
      '       [--sidecar <dir> | --staged-sidecar <输出目录内的一次性装配目录>] [--icon <icns>] [--web-dist <dir>] [--skip-build]',
      '       [--skip-sidecar] [--skip-web-dist] [--no-sign] [--no-zip] [--no-dmg] [--dry-run]',
      '       [--sparkle-feed <url>] [--sparkle-public-key <ed25519>] [--swift-args "<args>"]',
      '       [--sparkle-stable-feed <url>] [--sparkle-beta-feed <url>]（更新通道 URL；两条成对）',
    ],
    parse: parseBuildSwiftAppArgs,
    run: runBuildSwiftApp,
  })
}
