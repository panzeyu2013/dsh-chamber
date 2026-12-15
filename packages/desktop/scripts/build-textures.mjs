// Both addons run under the managed Node host. The Swift executable links
// ingress-darwin.cc separately through DSHChamberTexture.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../../vendor/harness-checkout/', import.meta.url))
const hop = join(root, 'apps/desktop/native/shared-texture')
const receiver = join(root, 'packages/shared-texture/frame-forwarding/native')

export function textureBuildPlan(out, arch, include) {
  if (!['arm64', 'x64'].includes(arch)) throw new Error('Unsupported texture architecture')
  const protocol = readFileSync(join(receiver, 'transport.h'), 'utf8').match(/#define DSH_FRAME_FORWARDING_PROTOCOL_VERSION (\d+)/u)
  if (!protocol) throw new Error('Missing frame-forwarding protocol')
  const entries = [
    ['shared-texture-hop', hop, ['hop.cc', 'hop-darwin.cc']],
    ['frame-forwarding', receiver, ['receiver.cc', 'transport.cc', 'desktop-bridge.cc']],
  ]
  const commands = entries.map(([name, directory, files]) => {
    const addon = join(out, name + '.node')
    const args = [
      '-arch', arch === 'x64' ? 'x86_64' : arch, '-mmacosx-version-min=14.0', '-std=c++17', '-O2', '-fPIC',
      '-I' + include, '-DNAPI_VERSION=8', '-DNODE_GYP_MODULE_NAME=dsh_' + name.replaceAll('-', '_'),
      '-shared', '-undefined', 'dynamic_lookup', '-Wl,-install_name,@rpath/' + name + '.node',
      ...files.map(file => join(directory, file)), '-framework', 'IOSurface', '-framework', 'CoreFoundation',
      ...(directory === receiver ? ['-lbsm'] : []), '-o', addon,
    ]
    return { addon, args }
  })
  const record = {
    platform: 'darwin-' + arch,
    protocolVersion: Number(protocol[1]),
    capabilities: ['transferable-tx', 'producer-local-handles'],
  }
  return { commands, record }
}

export function buildTextures(out, arch = process.arch) {
  if (process.platform !== 'darwin') throw new Error('Application previews require macOS')
  const include = process.env.DSH_NODE_INCLUDE || resolve(dirname(process.execPath), '../include/node')
  if (!existsSync(join(include, 'node_api.h'))) throw new Error('Set DSH_NODE_INCLUDE to the Node headers directory')
  const { commands, record } = textureBuildPlan(out, arch, include)
  const run = (tool, args) => {
    const result = spawnSync(tool, args, { stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(tool + ' failed to build macOS shared textures')
  }
  mkdirSync(out, { recursive: true })
  rmSync(join(out, 'frame-forwarding.json'), { force: true })
  for (const { addon, args } of commands) {
    run('xcrun', ['clang++', ...args])
    run('codesign', ['--force', '--sign', '-', addon])
  }
  copyFileSync(join(receiver, 'LICENSE'), join(out, 'frame-forwarding.LICENSE'))
  writeFileSync(join(out, 'frame-forwarding.json'), JSON.stringify(record, null, 2) + '\n')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  buildTextures(fileURLToPath(new URL('../dist/textures/', import.meta.url)))
}
