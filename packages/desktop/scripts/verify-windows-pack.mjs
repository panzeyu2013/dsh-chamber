#!/usr/bin/env node
/**
 * Verify a packaged Windows Electron app directory (win-unpacked) after
 * electron-builder. Shared by ci.yml test-windows-pack (unsigned, publish=never
 * but still NSIS target so app-update.yml is generated) and release.yml
 * build-windows (signed when WIN_CSC_LINK/WIN_CSC_KEY_PASSWORD are configured).
 *
 * Checks:
 *   - dsh-chamber-electron.exe / resources/app.asar / resources/vendor/dsh
 *     (win32-* platform manifest + @deepseek-ai/dsh package);
 *   - the packaged Electron payload inside app.asar (main.ts, compiled
 *     control-plane/preload, built web index), the generated extraResources
 *     (primary-runtime win32 layout, office-skills, pnpm) and the unpacked
 *     runner/host-launcher/shared-texture assets;
 *   - resources/app-update.yml exists with provider github, the chamber repo,
 *     updaterCacheDirName and the expected channel (beta builds carry
 *     channel: beta, stable builds carry none);
 *   - publisherName policy: signed builds MUST carry it (electron-updater
 *     verifies downloaded installers only when it is present), unsigned builds
 *     MUST NOT carry it (an unsigned artifact must not pass for a signed feed);
 *   - with --verify-signer on Windows: Authenticode status Valid and the
 *     signer subject contains the app-update.yml publisherName.
 *
 * Usage:
 *   node packages/desktop/scripts/verify-windows-pack.mjs <win-unpacked> (--signed | --unsigned) [--beta] [--verify-signer]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { argv, env, exit } from 'node:process'
import { isCliEntry } from '../../../scripts/lib/cli.mjs'
import {
  PE_MACHINE,
  WINDOWS_NATIVE_TEXTURE_DIR,
  WINDOWS_NATIVE_TEXTURE_FILES,
  inspectNativeTextureDirectory,
  inspectPeFile,
  isAllowedWindowsRuntimePe,
} from './native-texture-records.mjs'
import { PACKAGED_ASAR_REQUIRED, verifyPackagedRuntimeIntegrity } from './runtime-tree-descriptor.mjs'

export { PACKAGED_ASAR_REQUIRED }

const require = createRequire(import.meta.url)

export const APP_EXECUTABLE = 'dsh-chamber-electron.exe'
/** Windows shared-texture addons/records/licenses under lib/native/win32-x64. */
export const WINDOWS_NATIVE_TEXTURES = WINDOWS_NATIVE_TEXTURE_FILES
export const HOST_LAUNCHER_RELATIVE = 'dist/local-host-launcher.js'
/**
 * Parse the small flat subset of YAML electron-builder writes for
 * app-update.yml (scalars plus a scalar list such as publisherName).
 * @param {string} text - app-update.yml contents.
 * @returns {Record<string, string | string[]>} top-level keys in file order.
 */
export function parseAppUpdateYaml(text) {
  const values = {}
  const lines = String(text).split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^([A-Za-z0-9_][A-Za-z0-9_-]*):\s*(.*)$/u.exec(lines[index])
    if (match === null) continue
    const raw = match[2].trim()
    if (raw !== '') {
      values[match[1]] = raw.replace(/^['"]|['"]$/gu, '')
      continue
    }
    const list = []
    let next = index + 1
    while (next < lines.length) {
      const item = /^\s+-\s+(.*)$/u.exec(lines[next])
      if (item === null) break
      list.push(item[1].trim().replace(/^['"]|['"]$/gu, ''))
      next += 1
    }
    if (list.length > 0) {
      values[match[1]] = list
      index = next - 1
    } else {
      values[match[1]] = ''
    }
  }
  return values
}

/**
 * Pure verification of one win-unpacked directory.
 * @param {{ appDir: string, signed?: boolean, beta?: boolean, expectedCommit?: string | null }} options
 * @returns {{ problems: string[], update: Record<string, string | string[]>, publisherName: string | null, exePath: string, runtimePeFiles: string[] }}
 */
export function verifyWindowsPack({ appDir, signed = false, beta = false, expectedCommit = null }) {
  const problems = []
  const exePath = path.join(appDir, APP_EXECUTABLE)
  if (!existsSync(exePath)) problems.push('missing packaged executable: ' + exePath)
  const resourcesDir = path.join(appDir, 'resources')
  if (!existsSync(path.join(resourcesDir, 'app.asar'))) problems.push('missing resources/app.asar')
  else {
    try {
      const asar = require('@electron/asar')
      const packed = new Set(
        asar
          .listPackage(path.join(resourcesDir, 'app.asar'))
          .map(entry => entry.replace(/\\/g, '/').replace(/^\//, '')),
      )
      const missingEntries = PACKAGED_ASAR_REQUIRED.filter(relative => !packed.has(relative))
      if (missingEntries.length > 0) {
        problems.push('resources/app.asar is missing packaged Electron payload entries: ' + missingEntries.join(', '))
      }
    } catch (error) {
      problems.push('unreadable resources/app.asar: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked')
  const texturesDir = path.join(unpackedDir, ...WINDOWS_NATIVE_TEXTURE_DIR.split('/'))
  const missingTextures = WINDOWS_NATIVE_TEXTURES.filter(file => !existsSync(path.join(texturesDir, file)))
  if (missingTextures.length > 0) {
    problems.push(
      'missing unpacked Windows shared-texture assets under resources/app.asar.unpacked/' +
        WINDOWS_NATIVE_TEXTURE_DIR +
        ': ' +
        missingTextures.join(', '),
    )
  }
  const textureCheck = inspectNativeTextureDirectory(texturesDir, { platform: 'win32-x64', arch: 'x64' })
  for (const problem of textureCheck.problems) {
    const missingEntry =
      problem.startsWith('missing addon:') ||
      problem.startsWith('missing build record:') ||
      problem.startsWith('missing license:')
    if (missingTextures.length > 0 && missingEntry) continue
    problems.push('shared-texture: ' + problem)
  }
  if (!existsSync(path.join(unpackedDir, ...HOST_LAUNCHER_RELATIVE.split('/')))) {
    problems.push(
      'missing unpacked ' + HOST_LAUNCHER_RELATIVE + ' under resources/app.asar.unpacked (electron-builder asarUnpack)',
    )
  }
  const unpackedDistPackage = path.join(unpackedDir, 'dist', 'package.json')
  if (!existsSync(unpackedDistPackage)) {
    problems.push(
      'missing unpacked dist/package.json (the launcher is ESM; unpack it so Node resolves the module type)',
    )
  } else {
    try {
      const parsed = JSON.parse(readFileSync(unpackedDistPackage, 'utf8'))
      if (parsed?.type !== 'module')
        problems.push('unpacked dist/package.json type must be module, got ' + JSON.stringify(parsed?.type))
    } catch (error) {
      problems.push(
        'unreadable unpacked dist/package.json: ' + (error instanceof Error ? error.message : String(error)),
      )
    }
  }
  const pnpmFiles = ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/pnpm.mjs']
  const missingPnpm = pnpmFiles.filter(file => !existsSync(path.join(resourcesDir, 'pnpm', ...file.split('/'))))
  if (missingPnpm.length > 0) {
    problems.push('missing packaged pnpm resource file(s) under resources/pnpm: ' + missingPnpm.join(', '))
  }
  const primaryRuntimeDir = path.join(resourcesDir, 'primary-runtime')
  const runtimeJsonPath = path.join(primaryRuntimeDir, 'runtime.json')
  if (!existsSync(runtimeJsonPath)) {
    problems.push('missing packaged primary-runtime manifest: ' + runtimeJsonPath)
  } else {
    let manifest = null
    try {
      manifest = JSON.parse(readFileSync(runtimeJsonPath, 'utf8'))
    } catch (error) {
      problems.push(
        'unreadable primary-runtime runtime.json: ' + (error instanceof Error ? error.message : String(error)),
      )
    }
    if (manifest !== null) {
      if (manifest.platform !== 'win32')
        problems.push('primary-runtime runtime.json platform must be win32, got ' + JSON.stringify(manifest.platform))
      if (manifest.arch !== 'x64')
        problems.push('primary-runtime runtime.json arch must be x64, got ' + JSON.stringify(manifest.arch))
    }
  }
  const pythonExe = path.join(primaryRuntimeDir, 'dependencies', 'python', 'python.exe')
  if (!existsSync(pythonExe)) problems.push('missing packaged primary-runtime Windows Python interpreter: ' + pythonExe)
  const pythonSitePackages = path.join(primaryRuntimeDir, 'dependencies', 'python', 'Lib', 'site-packages')
  if (!existsSync(pythonSitePackages))
    problems.push('missing packaged primary-runtime Windows site-packages: ' + pythonSitePackages)
  const officeSkill = path.join(resourcesDir, 'office-skills', 'office', 'SKILL.md')
  if (!existsSync(officeSkill)) problems.push('missing packaged office skill asset: ' + officeSkill)
  const runtimeDir = path.join(resourcesDir, 'vendor', 'dsh')
  const dshManifestPath = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (!existsSync(dshManifestPath)) {
    problems.push('missing bundled dsh runtime: ' + dshManifestPath)
  } else {
    const runtimePath = path.join(runtimeDir, 'package.json')
    if (!existsSync(runtimePath)) {
      problems.push('missing bundled dsh runtime manifest: ' + runtimePath)
    } else {
      let runtime = null
      try {
        runtime = JSON.parse(readFileSync(runtimePath, 'utf8'))
      } catch (error) {
        problems.push(
          'unreadable bundled dsh runtime manifest: ' + (error instanceof Error ? error.message : String(error)),
        )
      }
      if (runtime !== null) {
        const platform = runtime.dsh?.platform
        if (typeof platform !== 'string' || !platform.startsWith('win32-')) {
          problems.push('wrong bundled dsh platform (expected win32-*, got ' + JSON.stringify(platform) + ')')
        }
        const dshVersion = runtime.dependencies?.['@deepseek-ai/dsh']
        if (typeof dshVersion !== 'string' || dshVersion === '') {
          problems.push('bundled dsh runtime manifest records no @deepseek-ai/dsh dependency')
        }
      }
    }
  }
  const updatePath = path.join(resourcesDir, 'app-update.yml')
  let update = {}
  if (!existsSync(updatePath)) {
    // app-update.yml is written for suitable Windows targets (nsis) even with
    // --publish=never; a --dir-only rehearsal would not write it.
    problems.push('missing ' + updatePath + ' (build the NSIS target, not only --dir)')
  } else {
    update = parseAppUpdateYaml(readFileSync(updatePath, 'utf8'))
    if (update.provider !== 'github')
      problems.push('app-update.yml provider must be github, got ' + JSON.stringify(update.provider))
    if (update.owner !== 'panzeyu2013')
      problems.push('app-update.yml owner must be panzeyu2013, got ' + JSON.stringify(update.owner))
    if (update.repo !== 'dsh-chamber')
      problems.push('app-update.yml repo must be dsh-chamber, got ' + JSON.stringify(update.repo))
    if (typeof update.updaterCacheDirName !== 'string' || update.updaterCacheDirName.trim() === '') {
      problems.push('app-update.yml must carry updaterCacheDirName')
    }
    const channel = update.channel
    if (beta) {
      if (channel !== 'beta')
        problems.push('beta build app-update.yml must carry channel: beta, got ' + JSON.stringify(channel))
    } else if (channel !== undefined && channel !== '') {
      problems.push('stable build app-update.yml must not carry a channel, got ' + JSON.stringify(channel))
    }
  }
  const rawPublisher = update.publisherName
  const publisherList = Array.isArray(rawPublisher) ? rawPublisher : rawPublisher ? [rawPublisher] : []
  const publisherName = publisherList.map(value => String(value).trim()).find(value => value !== '') ?? null
  if (signed && publisherName === null) {
    problems.push(
      'signed Windows build must write app-update.yml publisherName (electron-updater skips installer signature verification without it)',
    )
  }
  if (!signed && publisherName !== null) {
    problems.push(
      'unsigned Windows build must not write app-update.yml publisherName (got ' + JSON.stringify(publisherName) + ')',
    )
  }
  const integrity = verifyPackagedRuntimeIntegrity({ resourcesDir, expectedCommit, comparePreparedPeBytes: !signed })
  problems.push(...integrity.problems)
  const runtimePe = inspectRuntimePeFiles(resourcesDir)
  problems.push(...runtimePe.problems)
  return { problems, update, publisherName, exePath, runtimePeFiles: runtimePe.peFiles }
}

/**
 * Scan the runtime resource roots by PE header magic (not extension alone).
 * Returns the runtime PE files that need Authenticode verification and reports
 * malformed PE files or non-PE `.node` prebuilds that survived pruning.
 * Target-machine PE is allowed; `.exe`/`.dll` may also be a managed IL-only
 * AnyCPU assembly (CLR/COM descriptor with ILONLY and no 32BITREQUIRED), while
 * `.node`/`.pyd` must be real x64 native PE.
 * @param {string} resourcesDir
 * @returns {{ peFiles: string[], problems: string[] }}
 */
export function inspectRuntimePeFiles(resourcesDir) {
  const roots = [
    path.join(resourcesDir, 'vendor', 'dsh'),
    path.join(resourcesDir, 'app.asar.unpacked'),
    path.join(resourcesDir, 'primary-runtime'),
    path.join(resourcesDir, 'pnpm'),
  ]
  const peFiles = []
  const problems = []
  const visit = (root, relative = '') => {
    const directory = relative === '' ? root : path.join(root, relative)
    if (!existsSync(directory)) return
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const pathRelative = relative === '' ? entry.name : path.join(relative, entry.name)
      const full = path.join(root, pathRelative)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        visit(root, pathRelative)
        continue
      }
      if (!stat.isFile()) continue
      const display = path.relative(resourcesDir, full).split(path.sep).join('/')
      const lower = entry.name.toLowerCase()
      const inspection = inspectPeFile(full)
      if (inspection.kind === 'pe') {
        if (isAllowedWindowsRuntimePe(entry.name, inspection, PE_MACHINE.x64)) peFiles.push(full)
        else problems.push(`runtime PE is not x64 (machine 0x${inspection.machine.toString(16)}): ${display}`)
      } else if (
        inspection.kind === 'mz-invalid' ||
        lower.endsWith('.exe') ||
        lower.endsWith('.dll') ||
        lower.endsWith('.pyd')
      ) {
        problems.push(`runtime file is not a valid PE image: ${display}`)
      } else if (lower.endsWith('.node')) {
        problems.push(`runtime .node is not a PE x64 image (prune non-Windows prebuilds): ${display}`)
      }
    }
  }
  for (const root of roots) visit(root)
  peFiles.sort()
  return { peFiles, problems }
}

/**
 * Collect runtime PE files under resources/vendor/dsh, app.asar.unpacked,
 * primary-runtime and pnpm. The same PE set is signed by electron-builder's
 * signExts and verified as a batch after the app exe/installer signer check.
 */
export function collectRuntimePeFiles(resourcesDir) {
  return inspectRuntimePeFiles(resourcesDir).peFiles
}

/**
 * Strip signing-credential/secret environment variables before spawning the
 * PowerShell Authenticode verifier; only non-secret process env is inherited.
 */
export function scrubbedSignerEnvironment(environment = env) {
  const scrubbed = {}
  for (const [key, value] of Object.entries(environment)) {
    if (/^(?:CSC_|WIN_CSC_|APPLE_)/iu.test(key) || /^(?:GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN)$/iu.test(key)) continue
    scrubbed[key] = value
  }
  return scrubbed
}

/**
 * Assert the Authenticode signature on Windows for the app exe and NSIS
 * installer plus the runtime PE batch: status Valid, timestamp, publisherName
 * subject match and optional configured certificate thumbprint for every file.
 * @param {{ files: string[], runtimeFiles?: string[], publisherName: string, expectedThumbprint?: string | null, spawn?: typeof spawnSync }} options
 * @returns {{ ok: boolean, detail: string }}
 */
export function verifyWindowsSigner({
  files,
  runtimeFiles = [],
  publisherName,
  expectedThumbprint = null,
  spawn = spawnSync,
  environment = env,
}) {
  const thumbprint =
    expectedThumbprint === null || expectedThumbprint === undefined
      ? ''
      : String(expectedThumbprint)
          .replace(/[^0-9a-f]/giu, '')
          .toUpperCase()
  if (thumbprint !== '' && !/^[0-9A-F]{40}$/u.test(thumbprint)) {
    return { ok: false, detail: 'expected thumbprint must be a 40-hex SHA-1 certificate thumbprint' }
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$publisher = $env:DSH_CHAMBER_PUBLISHER',
    '$thumbprint = $env:DSH_CHAMBER_EXPECTED_THUMBPRINT',
    'foreach ($file in ($env:DSH_CHAMBER_SIGN_FILES -split "`n")) {',
    '  if (-not $file) { continue }',
    '  $sig = Get-AuthenticodeSignature -LiteralPath $file',
    '  if ($sig.Status -ne "Valid") { throw ("not validly Authenticode-signed: " + $file + " (" + $sig.Status + ")") }',
    '  if ($null -eq $sig.TimeStamperCertificate) { throw ("missing Authenticode timestamp: " + $file) }',
    '  if (-not $sig.SignerCertificate.Subject.Contains($publisher)) { throw ("publisherName does not match signer subject: " + $file) }',
    '  if ($thumbprint -and ($sig.SignerCertificate.Thumbprint -ne $thumbprint)) { throw ("signer thumbprint does not match configured certificate: " + $file) }',
    '}',
    'foreach ($file in ($env:DSH_CHAMBER_SIGN_RUNTIME_FILES -split "`n")) {',
    '  if (-not $file) { continue }',
    '  $sig = Get-AuthenticodeSignature -LiteralPath $file',
    '  if ($sig.Status -ne "Valid") { throw ("runtime PE not validly Authenticode-signed: " + $file + " (" + $sig.Status + ")") }',
    '  if ($null -eq $sig.TimeStamperCertificate) { throw ("runtime PE missing Authenticode timestamp: " + $file) }',
    '  if (-not $sig.SignerCertificate.Subject.Contains($publisher)) { throw ("runtime PE publisherName does not match signer subject: " + $file) }',
    '  if ($thumbprint -and ($sig.SignerCertificate.Thumbprint -ne $thumbprint)) { throw ("runtime PE signer thumbprint does not match configured certificate: " + $file) }',
    '}',
  ].join('\n')
  const result = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env: {
      ...scrubbedSignerEnvironment(environment),
      DSH_CHAMBER_SIGN_FILES: files.join('\n'),
      DSH_CHAMBER_SIGN_RUNTIME_FILES: runtimeFiles.join('\n'),
      DSH_CHAMBER_PUBLISHER: publisherName,
      DSH_CHAMBER_EXPECTED_THUMBPRINT: thumbprint,
    },
  })
  if (result.error !== undefined) return { ok: false, detail: result.error.message }
  if (result.status !== 0) {
    return {
      ok: false,
      detail: (result.stderr || result.stdout || '').trim() || 'powershell exit ' + String(result.status),
    }
  }
  return {
    ok: true,
    detail:
      'Authenticode signatures valid (timestamped) for app/installer and ' +
      String(runtimeFiles.length) +
      ' runtime PE files; signer subject matches publisherName' +
      (thumbprint === '' ? '' : ', thumbprint matches'),
  }
}

const USAGE =
  'usage: verify-windows-pack.mjs <win-unpacked> (--signed | --unsigned) [--beta] [--verify-signer --installer <installer.exe> [--expected-thumbprint <sha1>]]'

function main() {
  const args = argv.slice(2)
  let appDir = null
  let signed = null
  let beta = false
  let verifySigner = false
  let installer = null
  let expectedThumbprint = env.DSH_CHAMBER_EXPECTED_SIGNER_THUMBPRINT ?? env.WIN_CSC_THUMBPRINT ?? null
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--signed') signed = true
    else if (arg === '--unsigned') signed = false
    else if (arg === '--beta') beta = true
    else if (arg === '--verify-signer') verifySigner = true
    else if (arg === '--expected-thumbprint') {
      const value = args[index + 1]
      if (value === undefined || value.startsWith('--')) {
        console.error(USAGE)
        exit(2)
      }
      expectedThumbprint = value
      index += 1
    } else if (arg === '--installer') {
      const value = args[index + 1]
      if (value === undefined || value.startsWith('--')) {
        console.error(USAGE)
        exit(2)
      }
      installer = value
      index += 1
    } else if (arg.startsWith('--')) {
      console.error(USAGE)
      exit(2)
    } else if (appDir === null) {
      appDir = arg
    } else {
      console.error(USAGE)
      exit(2)
    }
  }
  if (appDir === null || signed === null) {
    console.error(USAGE)
    exit(2)
  }
  if (verifySigner && !signed) {
    console.error('--verify-signer requires --signed')
    exit(2)
  }
  if (verifySigner && installer === null) {
    console.error(
      '--verify-signer requires --installer <installer.exe> (electron-updater verifies the downloaded NSIS installer)',
    )
    exit(2)
  }
  const expectedCommit = env.DSH_CHAMBER_BUILD_COMMIT ?? env.GITHUB_SHA ?? null
  const result = verifyWindowsPack({ appDir, signed, beta, expectedCommit })
  const problems = [...result.problems]
  const signerFiles = [result.exePath]
  if (installer !== null) {
    if (!existsSync(installer)) problems.push('missing installer executable: ' + installer)
    else signerFiles.push(path.resolve(installer))
  }
  if (verifySigner && result.publisherName !== null) {
    const signer = verifyWindowsSigner({
      files: signerFiles,
      runtimeFiles: result.runtimePeFiles ?? collectRuntimePeFiles(path.join(appDir, 'resources')),
      publisherName: result.publisherName,
      expectedThumbprint,
    })
    if (!signer.ok) problems.push('signer verification failed: ' + signer.detail)
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error('verify-windows-pack: ' + problem)
    exit(1)
  }
  console.log(
    'verify-windows-pack: OK (' + (signed ? 'signed' : 'unsigned') + (beta ? ', beta' : ', stable') + ') - ' + appDir,
  )
  if (verifySigner)
    console.log(
      'verify-windows-pack: Authenticode signatures valid (timestamped), signer subject matches publisherName for app/installer and runtime PE files',
    )
}

const isEntry = isCliEntry(import.meta.url, argv[1])
if (isEntry) main()
