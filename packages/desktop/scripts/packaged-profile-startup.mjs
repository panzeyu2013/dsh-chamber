// Assembly only. Adapt the two reviewed published modules as a pair. An
// unfamiliar runtime keeps its original loader and initial reconciliation.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { replaceOnce, reviewedEntry } from './packaged-module.mjs'

const helper = 'profile-startup-inputs.mjs'
const bootDigest = '301398a745bafd73cae5137f0b580c6dfe484f281da67ebc3845a1c89ebc589e'
const hmrDigest = '202f01a3cace98b7e1e74c05984cd99be6fb3f6139187b4bbd0bee0e270609d9'

function adaptBoot(source) {
  let code = replaceOnce(
    source,
    'return anchorInsertedPluginNames(parsed, file);',
    'return parsedLayer(anchorInsertedPluginNames(parsed, file), file, content);',
  )
  // Keep the host's migration in the load path exactly once. HMR must see the
  // same post-migration manifest that determined the initial bundle layers.
  const manifest =
    'dropRetiredBundles(dir, migrateCuaBundle(dir, readProfileManifest(binName, dir), () => resolveBundleDir(binName, "@deepseek-ai/dsh-web-app", installAnchor, dir)))'
  code = replaceOnce(
    code,
    `const bundles = ${manifest}.dsh?.profile?.bundles ?? [];`,
    `const manifest = ${manifest}; const bundles = manifest.dsh?.profile?.bundles ?? [];`,
  )
  const userLayer =
    'const patches = options.userLayer !== false && existsSync(patchPath) ? loadOverlayPatches(binName, patchPath) : [];'
  code = replaceOnce(code, userLayer, userLayer + ' loadedProfile(patches, manifest);')
  const signature = 'function readProfilePatches(binName, context, initialProfile, warn) {'
  code = replaceOnce(code, signature, signature + ' const capture = observeLayers(context, initialProfile);')
  for (const layer of [
    'initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath)',
    'loadOptionalPatches(binName, join(context.home, "cordis.patch.yml"))',
  ]) {
    code = replaceOnce(code, '...' + layer + ' ?? []', '...capture(' + layer + ')')
  }
  code = replaceOnce(
    code,
    'context.overlayPaths.flatMap((path) => loadOverlayPatches(binName, path))',
    'context.overlayPaths.flatMap((path) => capture(loadOverlayPatches(binName, path)))',
  )
  return (
    adaptCompatibility(code) +
    '\nimport { parsedLayer, loadedProfile, observeLayers, passReader } from "../../../../' +
    helper +
    '";\n'
  )
}

// A cold packageOf() lookup and the compatibility check read the same file.
// Share that read within one synchronous pass. On a warm lookup the long-lived
// package metadata can predate an edit, so still check the file once per pass.
function adaptCompatibility(source) {
  let code = replaceOnce(
    source,
    'function readPackage(dir, fallbackName) {',
    'function readPackage(dir, fallbackName, read) {',
  )
  code = replaceOnce(
    code,
    'const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));',
    'const manifest = read(manifestPath);',
  )
  code = replaceOnce(
    code,
    'packageOf(specifier, parentURL) {',
    'packageOf(specifier, parentURL, read = readManifest) {',
  )
  code = replaceOnce(code, 'readPackage(dir, name)', 'readPackage(dir, name, read)')
  code = replaceOnce(
    code,
    'function manifestOf(ctx, name, parentURL) {',
    'function manifestOf(ctx, name, parentURL, readManifest) {',
  )
  code = replaceOnce(
    code,
    'packages?.packageOf(specifier, parentURL);',
    'packages?.packageOf(specifier, parentURL, readManifest);',
  )
  const check = 'function preflight(ctx, entries, parentURL, report) {'
  code = replaceOnce(code, check, check + ' const readOnce = passReader(readManifest); let runtimeVersion;')
  code = replaceOnce(code, 'manifestOf(ctx, row.name, base)', 'manifestOf(ctx, row.name, base, readOnce)')
  code = replaceOnce(
    code,
    'evaluatePluginCompatibility(manifest, exemptions);',
    'evaluatePluginCompatibility(manifest, exemptions, runtimeVersion ??= getDshRuntimeVersion());',
  )
  return code
}

function adaptHmr(source) {
  let code = replaceOnce(
    source,
    'let lastInputs;',
    'let lastInputs; let initial = takeInitialInputs(profile, patchFiles);',
  )
  code = replaceOnce(
    code,
    'const bundles = JSON.stringify(readProfileManifest("dsh", profile.dir).dsh?.profile?.bundles ?? []);',
    'const manifest = readProfileManifest("dsh", profile.dir); const bundles = JSON.stringify(manifest.dsh?.profile?.bundles ?? []);',
  )
  code = replaceOnce(
    code,
    'if (inputs === lastInputs) return;',
    'if (initial?.(manifest, inputs)) lastInputs = inputs; initial = undefined; if (inputs === lastInputs) return;',
  )
  return code + '\nimport { takeInitialInputs } from "../../../../' + helper + '";\n'
}

export function adaptPackagedProfileStartup(workspace) {
  const root = realpathSync(workspace)
  const boot = reviewedEntry(root, 'dsh-app-boot', bootDigest)
  const hmr = reviewedEntry(root, 'dsh-hmr', hmrDigest)
  const support = join(root, helper)
  if (!boot || !hmr || existsSync(support)) return false
  // Complete both transforms before the first write. I/O errors abort assembly.
  const loader = adaptBoot(boot.source)
  const watcher = adaptHmr(hmr.source)
  writeFileSync(support, readFileSync(new URL(helper, import.meta.url)), { flag: 'wx' })
  writeFileSync(boot.file, loader)
  writeFileSync(hmr.file, watcher)
  return true
}
