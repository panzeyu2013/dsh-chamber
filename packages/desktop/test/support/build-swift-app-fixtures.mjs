/** Native packaging fixtures shared by the macOS test files. */
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BRIDGE_SHIM_SOURCE, LOCALIZATIONS, MODULE_NAME, RESOURCE_BUNDLE_NAME, buildOutputDir, localizationDir, localizationFile, runBuildSwiftApp,
} from '../../../../macos/scripts/build-swift-app.mjs'
import { PAYLOAD_NODE_RELATIVE } from '../../../../scripts/lib/sidecar-assembly.mjs'
import { OFFICE_SKILL_FILES } from '../../scripts/prepare-office-assets.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
export const desktopDir = path.resolve(here, '..', '..')
export const macosDir = path.resolve(desktopDir, '..', '..', 'macos')
export const script = path.join(macosDir, 'scripts', 'build-swift-app.mjs')

/** chamber 壳版本（packages/desktop/package.json）——Info.plist 与
 *  sidecar/package.json 版本相等断言的同一期望值（⑥d 直测漂移反例）。 */
export const shellVersion = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8')).version

/** 组装测试共用的临时输出目录（每个用例独立）。 */
const OUT_PREFIX = 'dsh-swift-app-' + process.pid + '-'

/**
 * 进程被信号终止时仍要清掉的临时目录。打包测试会真的拷贝 .build/release 与
 * Sparkle.framework；兄弟文件失败时 runner 直接 SIGTERM 子进程（test-manifest
 * 的 stop 路径），此时 finally / after 都不会执行，残留会留在真实 TMPDIR。
 */
const terminalDirs = new Set()
const terminalCleanups = new Set()
const TERMINAL_SIGNALS = new Map([['SIGTERM', 15], ['SIGINT', 2], ['SIGHUP', 1]])
let terminalHookInstalled = false

/**
 * Register a best-effort cleanup that must run BEFORE the scratch directories are
 * removed on a terminal signal (a mount inside the scratch must be detached
 * first, otherwise rmSync fails with EBUSY and leaves the volume behind).
 * @param {() => void} cleanup - synchronous best-effort action.
 */
export function onTerminalCleanup(cleanup) {
  terminalCleanups.add(cleanup)
}

function sweepOnTerminate(dir) {
  terminalDirs.add(dir)
  if (terminalHookInstalled) return
  terminalHookInstalled = true
  for (const [signal, number] of TERMINAL_SIGNALS) {
    process.once(signal, () => {
      for (const cleanup of terminalCleanups) {
        try {
          cleanup()
        } catch { /* best effort: never mask the signal */ }
      }
      for (const registered of terminalDirs) {
        try {
          rmSync(registered, { recursive: true, force: true })
        } catch { /* best effort: never mask the signal */ }
      }
      // 以信号终止语义退出，别把被 kill 的子进程伪装成正常通过。
      process.exit(128 + number)
    })
  }
}

export function tempOut() {
  const dir = mkdtempSync(path.join(tmpdir(), OUT_PREFIX))
  sweepOnTerminate(dir)
  return dir
}

const unlinkedConfig = `fixture-without-sparkle-${process.pid}`
let unlinkedOutput

const DEFAULT_ICON_PATH = path.join(desktopDir, 'resources', 'icon.icns')
let tinyIconPath

function be32(value) {
  return Buffer.from([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff])
}

/**
 * 极小但结构合法的 .icns（magic + 总长 + 一条 icp4）。
 *
 * 夹具装配只断言 icon 的存在性与 Info.plist 引用，没有任何用例校验图标字节；
 * 而真图标是 1.78MB，十几次夹具装配各拷一份曾是本套件最大的写盘来源。
 * 默认图标路径（未显式 --icon）被换成这个夹具；显式 --icon 一律原样透传。
 */
export function writeTinyIcon() {
  if (tinyIconPath !== undefined) return tinyIconPath
  const payload = Buffer.from('89504e470d0a1a0a', 'hex')
  const entry = Buffer.concat([Buffer.from('icp4'), be32(8 + payload.length), payload])
  const target = path.join(tempOut(), 'icon.icns')
  writeFileSync(target, Buffer.concat([Buffer.from('icns'), be32(8 + entry.length), entry]))
  tinyIconPath = target
  return target
}

/** Use a real Mach-O without a Sparkle dependency for assembly-only fixtures. */
export function runFixtureBuildSwiftApp(options, io, deps) {
  if (options.config === 'release' && unlinkedOutput === undefined) {
    const { outputDir } = writeFakeSwiftBuild(unlinkedConfig,
      Object.fromEntries(LOCALIZATIONS.map(locale => [locale, '"common.ok" = "OK";\n'])))
    unlinkedOutput = outputDir
    fakeMachO(unlinkedOutput, MODULE_NAME)
  }
  const config = options.config === 'release' ? unlinkedConfig : options.config
  // 夹具装配用极小图标；显式 --icon（如 ⑳ 的缺图标负例）保持调用方给的路径。
  const iconPath = options.iconPath === DEFAULT_ICON_PATH ? writeTinyIcon() : options.iconPath
  return runBuildSwiftApp({ ...options, config, iconPath }, io, { ...deps, findSparkleFramework: () => null })
}

/**
 * 造一个真实（但极小）的 Mach-O 可执行文件——架构断言走 lipo，需要完整
 * Mach-O 头/load command，字节魔数不足以让 lipo 读出架构。测试拿它当假 node。
 */
const compiledFixtures = new Map()
let compilerOutput
after(() => {
  if (compilerOutput !== undefined) rmSync(compilerOutput, { recursive: true, force: true })
  if (unlinkedOutput !== undefined) rmSync(unlinkedOutput, { recursive: true, force: true })
  if (tinyIconPath !== undefined) rmSync(path.dirname(tinyIconPath), { recursive: true, force: true })
})

export function fakeMachO(dir, name, arch) {
  const target = path.join(dir, name)
  mkdirSync(path.dirname(target), { recursive: true })
  if (!compiledFixtures.has(arch)) {
    compilerOutput ??= mkdtempSync(path.join(tmpdir(), 'dsh-swift-mach-o-'))
    sweepOnTerminate(compilerOutput)
    const executable = path.join(compilerOutput, arch ?? 'host')
    execFileSync('cc', ['-x', 'c', ...(arch === undefined ? [] : ['-arch', arch]), '-o', executable, '-'], {
      input: 'int main(void) { return 0; }\n',
    })
    compiledFixtures.set(arch, executable)
  }
  copyFileSync(compiledFixtures.get(arch), target)
  chmodSync(target, 0o755)
  return target
}

/** 写一个最小可用的 sidecar 装配目录（真实 Mach-O payload node + sidecar.js /
 *  package.json / office-skills 结构锚点）。package.json 必须携带**壳版本**：
 *  装配腿按它做版本相等断言（缺 version / 版本漂移都 loud），夹具要给出真实
 *  build:sidecar 产物的形状。单 Node 裁决：Node 在 primary-runtime payload 里。 */
export function writeFakeSidecar(dir, nodeArch) {
  writeFileSync(path.join(dir, 'sidecar.js'), '// fake')
  writeFileSync(path.join(dir, 'local-host-launcher.js'), '// fake')
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: '@dsh-chamber/sidecar',
    version: shellVersion,
    private: true,
    type: 'module',
  }, null, 2))
  fakeMachO(dir, PAYLOAD_NODE_RELATIVE, nodeArch)
  const officeSkills = path.join(dir, 'office-skills')
  for (const relative of OFFICE_SKILL_FILES) {
    const target = path.join(officeSkills, relative)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, '# ' + relative + '\n')
  }
  return dir
}

/**
 * 造一份最小 SwiftPM 构建输出（macos/.build/<config>/），供真实装配腿的本地化
 * 负例使用：只满足装配步在本地化断言之前的输入契约（可执行占位 + 扁平资源包 +
 * bridge-shim.js + 调用方给的 .lproj 内容）。用独立 config 目录，绝不碰真实
 * .build/release（⑤/⑥/⑦ 等真实装配用例仍以它为输入）；负例在架构断言（lipo）
 * 之前就必须 loud。macos/.build/ 已在 macos/.gitignore 内，调用方负责清理。
 */
export function writeFakeSwiftBuild(config, localizations) {
  const outputDir = buildOutputDir(config)
  const bundleDir = path.join(outputDir, RESOURCE_BUNDLE_NAME)
  rmSync(outputDir, { recursive: true, force: true })
  // 仓库内 macos/.build 的夹具目录同样要在 SIGTERM 下自清（finally 不会跑）。
  sweepOnTerminate(outputDir)
  mkdirSync(bundleDir, { recursive: true })
  writeFileSync(path.join(outputDir, MODULE_NAME), '#!/bin/sh\nexit 0\n')
  copyFileSync(BRIDGE_SHIM_SOURCE, path.join(bundleDir, 'bridge-shim.js'))
  for (const [locale, content] of Object.entries(localizations)) {
    mkdirSync(localizationDir(bundleDir, locale), { recursive: true })
    writeFileSync(localizationFile(bundleDir, locale), content)
    writeFileSync(localizationFile(bundleDir, locale, 'InfoPlist.strings'),
      '"NSMicrophoneUsageDescription" = "Microphone test fixture";\n')
  }
  return { outputDir, bundleDir }
}

const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister'

/** Unregister the fixture bundles by path before their temporary paths disappear. */
export function unregisterSwiftAppTestBundles(dir) {
  if (!existsSync(dir)) return
  const bundles = readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.endsWith('.app'))
    .map(entry => path.join(dir, entry.name))
  if (bundles.length > 0) spawnSync(LSREGISTER, ['-u', ...bundles], { stdio: 'ignore' })
}

export function removeSwiftAppTestOutput(dir) {
  try {
    unregisterSwiftAppTestBundles(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
