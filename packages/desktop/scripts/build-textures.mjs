// Native shared-texture addons. The macOS Swift sidecar builds the Darwin hop
// and frame receiver with clang; the Windows Electron build compiles the hop,
// ingress and frame receiver with MSVC. The caller names the output directory:
// the Swift assembly uses its textures directory, while the Electron build
// places all addons beside the upstream lib/native/<platform>-<arch> layout.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { nativeTextureRecord, nativeTextureRecordPath, sha256File } from './native-texture-records.mjs'

const root = fileURLToPath(new URL('../../../vendor/harness-checkout/', import.meta.url))
const hop = join(root, 'apps/desktop/native/shared-texture')
const receiver = join(root, 'packages/shared-texture/frame-forwarding/native')
const capabilities = ['transferable-tx', 'producer-local-handles']
const environmentMarker = '--- dsh-chamber native build environment ---'

function frameForwardingProtocolVersion() {
  const protocol = readFileSync(join(receiver, 'transport.h'), 'utf8').match(
    /#define DSH_FRAME_FORWARDING_PROTOCOL_VERSION (\d+)/u,
  )
  if (!protocol) throw new Error('Missing frame-forwarding protocol')
  return Number(protocol[1])
}

function textureRecord(platform, protocolVersion) {
  return { platform, protocolVersion, capabilities }
}

export function textureBuildPlan(out, arch, include) {
  if (!['arm64', 'x64'].includes(arch)) throw new Error('Unsupported texture architecture')
  const protocolVersion = frameForwardingProtocolVersion()
  const entries = [
    ['shared-texture-hop', hop, ['hop.cc', 'hop-darwin.cc']],
    ['frame-forwarding', receiver, ['receiver.cc', 'transport.cc', 'desktop-bridge.cc']],
  ]
  const commands = entries.map(([name, directory, files]) => {
    const addon = join(out, name + '.node')
    const args = [
      '-arch',
      arch === 'x64' ? 'x86_64' : arch,
      '-mmacosx-version-min=14.0',
      '-std=c++17',
      '-O2',
      '-fPIC',
      '-I' + include,
      '-DNAPI_VERSION=8',
      '-DNODE_GYP_MODULE_NAME=dsh_' + name.replaceAll('-', '_'),
      '-shared',
      '-undefined',
      'dynamic_lookup',
      '-Wl,-install_name,@rpath/' + name + '.node',
      ...files.map(file => join(directory, file)),
      '-framework',
      'IOSurface',
      '-framework',
      'CoreFoundation',
      ...(directory === receiver ? ['-lbsm'] : []),
      '-o',
      addon,
    ]
    return { name, addon, args }
  })
  const record = textureRecord('darwin-' + arch, protocolVersion)
  return { commands, record }
}

const windowsAddons = [
  {
    name: 'shared-texture-hop',
    moduleName: 'dsh_shared_texture_hop',
    directory: hop,
    sources: ['hop.cc', 'hop-win32.cc'],
    libraries: [],
    compilerFlags: [],
  },
  {
    name: 'shared-texture-ingress',
    moduleName: 'dsh_shared_texture_ingress',
    directory: hop,
    sources: ['ingress.cc', 'ingress-win32.cc'],
    libraries: ['bcrypt.lib', 'dxgi.lib'],
    compilerFlags: [],
  },
  {
    name: 'frame-forwarding',
    moduleName: 'dsh_frame_forwarding',
    directory: receiver,
    sources: ['receiver.cc', 'transport.cc', 'desktop-bridge.cc'],
    libraries: ['d3d11.lib', 'dxgi.lib', 'advapi32.lib', 'bcrypt.lib'],
    compilerFlags: ['/D_WIN32_WINNT=0x0602'],
  },
]

/**
 * Pure Windows build plan: the MSVC commands for the three addons and the Node-API import library.
 * @param out - Output directory that receives the addons and the frame-forwarding build record.
 * @param arch - Target architecture.
 * @param paths - Node-API header include directory, node-api-headers root and scratch directory.
 * @returns Build commands, node library command and the frame-forwarding record.
 */
export function windowsTextureBuildPlan(out, arch, { include, headers, scratch }) {
  if (!['arm64', 'x64'].includes(arch)) throw new Error('Unsupported texture architecture')
  if (
    typeof include !== 'string' ||
    include === '' ||
    typeof headers !== 'string' ||
    headers === '' ||
    typeof scratch !== 'string' ||
    scratch === ''
  ) {
    throw new Error('Windows texture build needs include, headers, and scratch paths')
  }
  const protocolVersion = frameForwardingProtocolVersion()
  const nodeLibrary = join(scratch, 'node.lib')
  const nodeLibraryArgs = [
    '/nologo',
    `/def:${join(headers, 'def', 'node_api.def')}`,
    '/name:node.exe',
    `/machine:${arch}`,
    `/out:${nodeLibrary}`,
  ]
  const objectDirectory = scratch.endsWith(sep) ? scratch : scratch + sep
  const commands = windowsAddons.map(addon => {
    const addonPath = join(out, `${addon.name}.node`)
    const sources = [...addon.sources.map(file => join(addon.directory, file)), join(hop, 'win-delay-load.cc')]
    for (const source of sources) if (!existsSync(source)) throw new Error(`Missing native source: ${source}`)
    const args = [
      '/nologo',
      '/LD',
      '/O2',
      '/EHsc',
      '/MD',
      '/std:c++17',
      '/W4',
      ...addon.compilerFlags,
      `/I${include}`,
      '/DNAPI_VERSION=8',
      `/DNODE_GYP_MODULE_NAME=${addon.moduleName}`,
      `/Fo${objectDirectory}`,
      ...sources,
      '/link',
      '/DELAYLOAD:node.exe',
      'delayimp.lib',
      nodeLibrary,
      ...addon.libraries,
      `/IMPLIB:${join(scratch, `${addon.name}.lib`)}`,
      `/OUT:${addonPath}`,
    ]
    return { name: addon.name, moduleName: addon.moduleName, addon: addonPath, sources, args }
  })
  return {
    platform: `win32-${arch}`,
    record: textureRecord(`win32-${arch}`, protocolVersion),
    nodeLibrary: { output: nodeLibrary, args: nodeLibraryArgs },
    commands,
    license: join(receiver, 'LICENSE'),
    delayLoadLicense: join(hop, 'win-delay-load.LICENSE'),
  }
}

/** The vcvarsall.bat target for a build host and target architecture. */
export function vcvarsallTarget(host, arch) {
  return host === arch ? arch : `${host}_${arch}`
}

/** Parse the environment `set` prints after vcvarsall.bat's marker. */
export function parseDeveloperEnvironment(output) {
  const lines = output.split(/\r?\n/u)
  const marker = lines.findIndex(line => line.trim() === environmentMarker)
  if (marker < 0) throw new Error('native build: vcvarsall.bat printed no environment')
  const environment = {}
  for (const line of lines.slice(marker + 1)) {
    const separator = line.indexOf('=', 1)
    if (separator > 0) environment[line.slice(0, separator)] = line.slice(separator + 1)
  }
  return environment
}

function windowsBuildEnvironment(arch, environment = process.env) {
  if (process.platform !== 'win32' || environment.VSCMD_ARG_TGT_ARCH === arch) return environment
  const component =
    arch === 'arm64'
      ? 'Microsoft.VisualStudio.Component.VC.Tools.ARM64'
      : 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'
  const programFiles = Object.entries(environment).find(([name]) => name.toLowerCase() === 'programfiles(x86)')?.[1]
  const located =
    programFiles === undefined
      ? undefined
      : spawnSync(
          join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
          ['-latest', '-products', '*', '-requires', component, '-property', 'installationPath'],
          { encoding: 'utf8', env: environment, windowsHide: true },
        )
  const installation = located?.status === 0 ? located.stdout.trim() : ''
  if (installation === '') {
    throw new Error(`shared textures: win32-${arch} needs Visual Studio C++ build tools (${component})`)
  }
  const vcvarsall = join(installation, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat')
  const target = vcvarsallTarget(process.arch, arch)
  const result = spawnSync(
    'cmd.exe',
    ['/d', '/s', '/c', `"call "${vcvarsall}" ${target} && echo ${environmentMarker} && set"`],
    {
      encoding: 'utf8',
      env: environment,
      windowsHide: true,
      windowsVerbatimArguments: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`shared textures: vcvarsall.bat ${target} failed (${String(result.status)}): ${result.stdout}`)
  }
  return parseDeveloperEnvironment(result.stdout)
}

/**
 * Locate a node-api-headers package root containing include/node_api.h and def/node_api.def.
 * @param environment - Build environment; DSH_NODE_API_HEADERS wins, then package resolution and the pinned vendor checkout.
 * @returns The package root, or undefined when no candidate is complete.
 */
export function resolveNodeApiHeaders(environment = process.env) {
  const candidates = []
  const explicit = environment.DSH_NODE_API_HEADERS
  if (typeof explicit === 'string' && explicit !== '') candidates.push(explicit)
  try {
    candidates.push(dirname(createRequire(import.meta.url).resolve('node-api-headers/package.json')))
  } catch {
    // node-api-headers is optional in the workspace install; the pinned vendor checkout is the fallback.
  }
  candidates.push(join(root, 'packages/shared-texture/frame-forwarding/node_modules/node-api-headers'))
  candidates.push(join(root, 'apps/desktop/node_modules/node-api-headers'))
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'include', 'node_api.h')) && existsSync(join(candidate, 'def', 'node_api.def')))
      return candidate
  }
  return undefined
}

/**
 * Locate the directory holding node_api.h for the target Node-API version.
 * @param environment - Build environment; DSH_NODE_INCLUDE wins, then node-api-headers and the running Node's headers.
 * @param headers - Resolved node-api-headers root, when available.
 * @returns The include directory, or undefined when node_api.h is absent.
 */
export function resolveNodeApiInclude(environment = process.env, headers = resolveNodeApiHeaders(environment)) {
  const candidates = []
  const explicit = environment.DSH_NODE_INCLUDE
  if (typeof explicit === 'string' && explicit !== '') candidates.push(explicit)
  if (headers !== undefined) candidates.push(join(headers, 'include'))
  candidates.push(resolve(dirname(process.execPath), '../include/node'))
  for (const candidate of candidates) if (existsSync(join(candidate, 'node_api.h'))) return candidate
  return undefined
}

/** Compile the Windows addons with MSVC and write their build record beside them. */
export function buildWindowsTextures(out, arch = process.arch, options = {}) {
  if (process.platform !== 'win32') throw new Error('Windows shared textures require Windows')
  const environment = options.environment ?? process.env
  const headers = options.headers ?? resolveNodeApiHeaders(environment)
  if (headers === undefined) {
    throw new Error(
      'Set DSH_NODE_API_HEADERS to the node-api-headers directory (include/node_api.h and def/node_api.def)',
    )
  }
  const include = options.include ?? resolveNodeApiInclude(environment, headers)
  if (include === undefined) throw new Error('Set DSH_NODE_INCLUDE to the Node headers directory')
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-chamber-textures-'))
  try {
    const { commands, nodeLibrary, record, license, delayLoadLicense } = windowsTextureBuildPlan(out, arch, {
      include,
      headers,
      scratch,
    })
    const buildEnvironment = windowsBuildEnvironment(arch, environment)
    const run = (tool, args) => {
      const result = spawnSync(tool, args, { env: buildEnvironment, stdio: 'inherit', windowsHide: true })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(tool + ' failed to build Windows shared textures')
    }
    if (!existsSync(license)) throw new Error(`Missing shared-texture license: ${license}`)
    if (!existsSync(delayLoadLicense)) throw new Error(`Missing delay-load license: ${delayLoadLicense}`)
    mkdirSync(out, { recursive: true })
    for (const command of commands) rmSync(nativeTextureRecordPath(out, command.name), { force: true })
    run('lib.exe', nodeLibrary.args)
    for (const command of commands) {
      run('cl.exe', command.args)
      if (!existsSync(command.addon)) throw new Error(`Missing Windows shared texture addon: ${command.addon}`)
    }
    copyFileSync(license, join(out, 'frame-forwarding.LICENSE'))
    copyFileSync(delayLoadLicense, join(out, 'win-delay-load.LICENSE'))
    for (const command of commands) {
      const addonRecord = nativeTextureRecord({
        name: command.name,
        platform: record.platform,
        sha256: sha256File(command.addon),
        protocolVersion: record.protocolVersion,
        capabilities: record.capabilities,
      })
      writeFileSync(nativeTextureRecordPath(out, command.name), JSON.stringify(addonRecord, null, 2) + '\n')
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export function buildTextures(out, arch = process.arch, options = {}) {
  if (process.platform === 'win32') return buildWindowsTextures(out, arch, options)
  if (process.platform !== 'darwin') throw new Error('Application previews require macOS or Windows')
  const include = process.env.DSH_NODE_INCLUDE || resolve(dirname(process.execPath), '../include/node')
  if (!existsSync(join(include, 'node_api.h'))) throw new Error('Set DSH_NODE_INCLUDE to the Node headers directory')
  const { commands, record } = textureBuildPlan(out, arch, include)
  const run = (tool, args) => {
    const result = spawnSync(tool, args, { stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(tool + ' failed to build macOS shared textures')
  }
  mkdirSync(out, { recursive: true })
  for (const { name } of commands) rmSync(nativeTextureRecordPath(out, name), { force: true })
  for (const { addon, args } of commands) {
    run('xcrun', ['clang++', ...args])
    run('codesign', ['--force', '--sign', '-', addon])
  }
  copyFileSync(join(receiver, 'LICENSE'), join(out, 'frame-forwarding.LICENSE'))
  for (const { name, addon } of commands) {
    const addonRecord = nativeTextureRecord({
      name,
      platform: record.platform,
      sha256: sha256File(addon),
      protocolVersion: record.protocolVersion,
      capabilities: record.capabilities,
    })
    writeFileSync(nativeTextureRecordPath(out, name), JSON.stringify(addonRecord, null, 2) + '\n')
  }
}

function parseCliArgs(argv) {
  let out = fileURLToPath(new URL('../dist/textures/', import.meta.url))
  let arch = process.arch
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--out') {
      const value = argv[++index]
      if (value === undefined) throw new Error('--out needs a directory')
      out = resolve(value)
    } else if (arg === '--arch') {
      const value = argv[++index]
      if (value === undefined) throw new Error('--arch needs x64 or arm64')
      arch = value
    } else {
      throw new Error('Unknown build-textures argument: ' + String(arg))
    }
  }
  return { out, arch }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { out, arch } = parseCliArgs(process.argv.slice(2))
  buildTextures(out, arch)
}
