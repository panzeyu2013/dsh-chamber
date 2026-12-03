/** Native packaging fixtures shared by the macOS test files. */
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BRIDGE_SHIM_SOURCE, MODULE_NAME, RESOURCE_BUNDLE_NAME, buildOutputDir, localizationDir, localizationFile, runBuildSwiftApp,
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

export function tempOut() {
  return mkdtempSync(path.join(tmpdir(), OUT_PREFIX))
}

const unlinkedConfig = `fixture-without-sparkle-${process.pid}`
let unlinkedOutput

/** Use a real Mach-O without a Sparkle dependency for assembly-only fixtures. */
export function runFixtureBuildSwiftApp(options, io, deps) {
  if (options.config === 'release' && unlinkedOutput === undefined) {
    const { outputDir } = writeFakeSwiftBuild(unlinkedConfig, {
      en: '"common.ok" = "OK";\n',
      'zh-Hans': '"common.ok" = "确定";\n',
    })
    unlinkedOutput = outputDir
    fakeMachO(unlinkedOutput, MODULE_NAME)
  }
  const config = options.config === 'release' ? unlinkedConfig : options.config
  return runBuildSwiftApp({ ...options, config }, io, { ...deps, findSparkleFramework: () => null })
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
})

export function fakeMachO(dir, name, arch) {
  const target = path.join(dir, name)
  mkdirSync(path.dirname(target), { recursive: true })
  if (!compiledFixtures.has(arch)) {
    compilerOutput ??= mkdtempSync(path.join(tmpdir(), 'dsh-swift-mach-o-'))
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
