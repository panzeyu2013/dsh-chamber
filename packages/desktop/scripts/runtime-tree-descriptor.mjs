#!/usr/bin/env node
/**
 * Runtime tree descriptor + packaged identity verification (Windows Electron).
 *
 * Upstream seals prepared runtime trees (runtime-tree.ts) and verifies unpacked
 * bytes after packaging (windows-asar-unpack.mjs). Chamber's descriptor is written
 * after electron-builder copies/signs extraResources (afterPack) and refreshed
 * after code signing (afterSign), because authenticode changes PE bytes; it covers
 * the three extraResources trees and every ASAR-unpacked file, and
 * verify-windows-pack re-checks both before release.
 */
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'

const require = createRequire(import.meta.url)

/** Descriptor filename at the root of resources/ (outside app.asar). */
export const RUNTIME_TREE_DESCRIPTOR_RELATIVE = 'runtime-tree.json'
/** Pre-pack source tree descriptor stored inside app.asar by beforePack. */
export const SOURCE_RUNTIME_DESCRIPTOR_RELATIVE = 'dist/runtime-tree-source.json'
export const RUNTIME_TREE_DESCRIPTOR_VERSION = 1
export const RUNTIME_TREE_NAMES = Object.freeze(['vendor/dsh', 'primary-runtime', 'office-skills', 'pnpm'])
export const UNPACKED_PE_EXTENSIONS = Object.freeze(['.exe', '.dll', '.node', '.pyd'])
/** Packaged asar entries the Windows Electron main path loads at startup. */
export const PACKAGED_ASAR_REQUIRED = Object.freeze([
  'package.json',
  'electron/main.ts',
  'dist/preload.cjs',
  'dist/control-plane/index.js',
  'dist/web/index.html',
])

function sha256File(file) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const fd = openSync(file, 'r')
  try {
    let bytesRead
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function sortedEntries(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Inventory every regular file under a tree. Symlinks and special files fail closed.
 * Executable bits are recorded; verification applies them on non-Windows hosts
 * (NTFS/copying does not preserve POSIX modes).
 * @returns {{ path: string, bytes: number, sha256: string, executable: boolean }[]}
 */
export function inventoryRuntimeTree(root) {
  const files = []
  const visit = relative => {
    const absolute = relative === '' ? root : join(root, relative)
    for (const entry of sortedEntries(absolute)) {
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`
      const full = join(root, path)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) throw new Error(`runtime tree must not contain symlinks: ${path}`)
      if (stat.isDirectory()) {
        visit(path)
        continue
      }
      if (!stat.isFile()) throw new Error(`runtime tree contains non-regular file: ${path}`)
      files.push({
        path,
        bytes: stat.size,
        sha256: sha256File(full),
        executable: (stat.mode & 0o111) !== 0,
      })
    }
  }
  visit('')
  return files
}

/**
 * Compute the tree section for the three packaged extraResources trees.
 * @param {{ desktopDir: string, roots?: Record<string, string> }} options
 */
export function createRuntimeTreeDescriptor({ desktopDir, roots = runtimeTreeRoots(desktopDir) }) {
  const trees = {}
  for (const name of Object.keys(roots)) {
    const root = roots[name]
    if (!existsSync(root)) throw new Error(`missing runtime tree: ${name} (${root})`)
    const stat = lstatSync(root)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`runtime tree must be a directory: ${name}`)
    trees[name] = inventoryRuntimeTree(root)
  }
  return { version: RUNTIME_TREE_DESCRIPTOR_VERSION, trees }
}

export function runtimeTreeRoots(desktopDir) {
  return {
    'vendor/dsh': join(desktopDir, 'vendor', 'dsh'),
    'primary-runtime': join(desktopDir, 'resources', 'primary-runtime'),
    'office-skills': join(desktopDir, 'resources', 'office-skills'),
  }
}

export function runtimeTreeRootsForResources(resourcesDir) {
  return {
    'vendor/dsh': join(resourcesDir, 'vendor', 'dsh'),
    'primary-runtime': join(resourcesDir, 'primary-runtime'),
    'office-skills': join(resourcesDir, 'office-skills'),
    pnpm: join(resourcesDir, 'pnpm'),
  }
}

/**
 * Compare a tree descriptor to physical trees. Returns human-readable problems;
 * an empty array means exact membership, size, sha256 and (on POSIX) executable parity.
 */
export function verifyRuntimeTreeDescriptor(
  descriptor,
  { roots, checkExecutable = process.platform !== 'win32' } = {},
) {
  const problems = []
  if (descriptor === null || typeof descriptor !== 'object' || descriptor.version !== RUNTIME_TREE_DESCRIPTOR_VERSION) {
    return [`runtime descriptor has unsupported shape/version: ${JSON.stringify(descriptor?.version)}`]
  }
  const treeNames =
    descriptor.trees !== null && typeof descriptor.trees === 'object' && !Array.isArray(descriptor.trees)
      ? Object.keys(descriptor.trees)
      : []
  const expectedNames = Object.keys(roots)
  if (treeNames.length !== expectedNames.length || !expectedNames.every(name => treeNames.includes(name))) {
    problems.push(
      `runtime descriptor trees must be exactly [${expectedNames.join(', ')}], got [${treeNames.join(', ')}]`,
    )
  }
  for (const name of expectedNames) {
    const expected = descriptor.trees?.[name]
    if (!Array.isArray(expected)) {
      problems.push(`runtime descriptor is missing tree ${name}`)
      continue
    }
    const root = roots[name]
    let actual
    try {
      if (!existsSync(root)) throw new Error('missing directory')
      actual = inventoryRuntimeTree(root)
    } catch (error) {
      problems.push(`runtime tree ${name} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const expectedByPath = new Map()
    for (const entry of expected) {
      if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string' || entry.path === '') {
        problems.push(`runtime descriptor ${name} contains an invalid entry`)
        continue
      }
      if (expectedByPath.has(entry.path)) problems.push(`runtime descriptor ${name} has duplicate entry ${entry.path}`)
      expectedByPath.set(entry.path, entry)
    }
    const actualByPath = new Map(actual.map(entry => [entry.path, entry]))
    for (const [path, entry] of expectedByPath) {
      const physical = actualByPath.get(path)
      if (physical === undefined) {
        problems.push(`runtime tree ${name} is missing ${path}`)
        continue
      }
      if (entry.bytes !== physical.bytes)
        problems.push(
          `runtime tree ${name} ${path} bytes changed (expected ${String(entry.bytes)}, got ${String(physical.bytes)})`,
        )
      if (entry.sha256 !== physical.sha256) problems.push(`runtime tree ${name} ${path} sha256 changed`)
      if (checkExecutable && entry.executable !== physical.executable)
        problems.push(`runtime tree ${name} ${path} executable bit changed`)
    }
    for (const path of actualByPath.keys()) {
      if (!expectedByPath.has(path)) problems.push(`runtime tree ${name} has unexpected file ${path}`)
    }
  }
  return problems
}

function walkAsarHeader(node, prefix, out) {
  if (node === null || typeof node !== 'object' || node.files === undefined) return
  for (const [name, child] of Object.entries(node.files)) {
    const path = prefix === '' ? name : `${prefix}/${name}`
    if (child !== null && typeof child === 'object' && child.files !== undefined) walkAsarHeader(child, path, out)
    else out.set(path, child)
  }
}

function readAsarEntries(asarPath) {
  const asar = require('@electron/asar')
  const entries = new Map()
  walkAsarHeader(asar.getRawHeader(asarPath).header, '', entries)
  return entries
}

function isPePath(path) {
  return UNPACKED_PE_EXTENSIONS.some(ext => path.toLowerCase().endsWith(ext))
}

function physicalPath(root, path) {
  return join(root, ...path.split('/'))
}

/** Inventory every ASAR-unpacked file after electron-builder has written it. */
export function inventoryAsarUnpacked({ asarPath, unpackedDir }) {
  const entries = readAsarEntries(asarPath)
  const files = []
  for (const [path, entry] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
    if (entry === null || typeof entry !== 'object' || entry.unpacked !== true) continue
    if (entry.link !== undefined) throw new Error(`unpacked ASAR entry is a link: ${path}`)
    const physical = physicalPath(unpackedDir, path)
    if (!existsSync(physical)) throw new Error(`unpacked ASAR entry is missing on disk: ${path}`)
    const stat = lstatSync(physical)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`unpacked ASAR entry is not a regular file: ${path}`)
    files.push({ path, bytes: stat.size, sha256: sha256File(physical) })
  }
  return files
}

/** Build traceability recorded in the packaged descriptor. */
export function buildTraceability(environment = process.env) {
  const rawCommit = environment.DSH_CHAMBER_BUILD_COMMIT ?? environment.GITHUB_SHA ?? null
  let commit = null
  if (rawCommit !== null && String(rawCommit).trim() !== '') {
    const value = String(rawCommit).trim()
    if (!/^[0-9a-f]{40}$/iu.test(value)) throw new Error('build commit must be a 40-hex git SHA')
    commit = value.toLowerCase()
  }
  const rawDirty = environment.DSH_CHAMBER_BUILD_DIRTY
  let dirty = null
  if (rawDirty === 'true' || rawDirty === '1') dirty = true
  else if (rawDirty === 'false' || rawDirty === '0') dirty = false
  else if (rawDirty !== undefined && rawDirty !== '') throw new Error('DSH_CHAMBER_BUILD_DIRTY must be true or false')
  return { commit, dirty }
}

/**
 * Build the full packaged descriptor: the three trees, every ASAR-unpacked file
 * and build traceability. Called afterPack (extraResources are already copied/
 * signed) and refreshed from afterSign after electron-builder signs
 * app.asar.unpacked PE files.
 */
export function createPackagedRuntimeDescriptor({
  resourcesDir,
  asarPath = join(resourcesDir, 'app.asar'),
  env = process.env,
} = {}) {
  const treeDescriptor = createRuntimeTreeDescriptor({
    desktopDir: resourcesDir,
    roots: runtimeTreeRootsForResources(resourcesDir),
  })
  return {
    version: RUNTIME_TREE_DESCRIPTOR_VERSION,
    trees: treeDescriptor.trees,
    unpacked: inventoryAsarUnpacked({ asarPath, unpackedDir: join(resourcesDir, 'app.asar.unpacked') }),
    build: buildTraceability(env),
  }
}

export function runtimeDescriptorPath(resourcesDir) {
  return join(resourcesDir, RUNTIME_TREE_DESCRIPTOR_RELATIVE)
}

function normalizeTreePath(value) {
  return String(value).replaceAll('\\', '/').replace(/^\.\//u, '')
}

let cachedFileMatcher

/** Reuse electron-builder's own minimatch ({dot:true}) FileMatcher semantics. */
function createElectronFileMatcher(from, patterns) {
  if (cachedFileMatcher === undefined) {
    const builderRequire = createRequire(require.resolve('electron-builder'))
    cachedFileMatcher = builderRequire('app-builder-lib/out/fileMatcher.js').FileMatcher
  }
  return new cachedFileMatcher(from, from, value => value, patterns)
}

/**
 * Build the effective filter the same way electron-builder's copyFiles does:
 * an empty or negative-only filter starts from the all-files glob; minimatch is created
 * with `{dot:true}` so `.bin`, `.pnpm`, nested `.history` and other dotfiles
 * are copied except for the two names builder-util omits during traversal.
 */
function createExtraResourcesFilter(from, patterns) {
  const matcher = createElectronFileMatcher(from, patterns)
  if (matcher.isEmpty() || matcher.containsOnlyIgnore()) matcher.prependPattern('**/*')
  const matches = matcher.createFilter()
  return (file, stat) => {
    // builder-util's copyDir skips these names before consulting FileMatcher.
    // Mirror that traversal only for source selection, never for package checks.
    const name = basename(file)
    return name !== '.gitkeep' && name !== '.DS_Store' && matches(file, stat)
  }
}

/**
 * Match one extraResources FileMatcher relative path against its filter list
 * using electron-builder's FileMatcher/filter semantics (minimatch dot:true,
 * negation, and empty/negative-only defaults to the all-files glob). The source descriptor uses the
 * package.json extraResources entries as the single source of truth, so files
 * excluded there (e.g. vendor/dsh/patches) are also absent from the prepared
 * source descriptor while dotfiles inside copied trees remain present.
 */
export function matchesExtraResourcesFilter(relativePath, patterns, { isDirectory = false } = {}) {
  const root = process.cwd()
  const filter = createExtraResourcesFilter(root, patterns)
  const full = join(root, ...normalizeTreePath(relativePath).split('/'))
  return filter(full, { isDirectory: () => isDirectory })
}

const PACKAGE_JSON_PROTECTED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function isJsonObjectLike(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** builder-util-runtime deepAssign semantics for electron-builder extraMetadata. */
function deepAssignJson(target, source) {
  if (target === source || source === null || typeof source !== 'object') return target
  for (const key of Object.getOwnPropertyNames(source)) {
    if (PACKAGE_JSON_PROTECTED_KEYS.has(key)) continue
    const value = source[key]
    if (value === undefined) continue
    const previous = target[key]
    if (Array.isArray(previous) && Array.isArray(value)) {
      target[key] = Array.from(new Set(previous.concat(value)))
    } else if (isJsonObjectLike(previous) && isJsonObjectLike(value)) {
      deepAssignJson(previous, value)
    } else {
      target[key] = value
    }
  }
  return target
}

/**
 * Reproduce electron-builder's main-package.json transform so the source-side
 * digest for the packed `package.json` is the expected post-transform bytes:
 * merge resolved config.extraMetadata (beta channel etc), then remove build
 * metadata, scripts, keywords, devDependencies and babel (unless a babel
 * dependency exists); see app-builder-lib fileTransformer/modifyMainPackageJson.
 * When neither extraMetadata nor cleanup changes anything the builder returns
 * null and copies the original package.json bytes verbatim, so return sourceText.
 */
export function electronBuilderMainPackageJson(sourceText, config = {}) {
  const data = JSON.parse(sourceText)
  const extraMetadata = config?.extraMetadata
  if (extraMetadata !== null && extraMetadata !== undefined) deepAssignJson(data, extraMetadata)
  const ignored = new Set([
    'dist',
    'gitHead',
    'build',
    'jspm',
    'ava',
    'xo',
    'nyc',
    'eslintConfig',
    'contributors',
    'bundleDependencies',
    'tags',
  ])
  const removeScripts = config?.removePackageScripts !== false
  const removeKeywords = config?.removePackageKeywords !== false
  const deps = data.dependencies
  const removeBabel =
    deps !== null &&
    typeof deps === 'object' &&
    !Object.getOwnPropertyNames(deps).some(name => name.startsWith('babel'))
  let changed = false
  for (const prop of Object.getOwnPropertyNames(data)) {
    if (
      prop.startsWith('_') ||
      ignored.has(prop) ||
      (removeScripts && prop === 'scripts') ||
      (removeKeywords && prop === 'keywords') ||
      prop === 'devDependencies' ||
      (removeBabel && prop === 'babel')
    ) {
      delete data[prop]
      changed = true
    }
  }
  if (changed || (extraMetadata !== null && extraMetadata !== undefined)) return JSON.stringify(data, null, 2)
  return sourceText
}

/**
 * Build the prepared-source descriptor from the resolved electron-builder
 * extraResources config when supplied (beforePack mutates packager.config with
 * dynamic pnpm negations); otherwise from package.json. Mirrors the actual
 * FileSet membership instead of inventorying the whole source directory (e.g.
 * vendor/dsh/patches is copied nowhere), plus expected packed app.asar member
 * digests (electron-builder transforms the main package.json before packing,
 * so that one digest is the post-cleanup bytes).
 */
export function createPreparedSourceDescriptor({ desktopDir, extraResources, config, asarRoot = desktopDir } = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(
      'createPreparedSourceDescriptor requires the resolved electron-builder config (extraResources + extraMetadata); raw package.json fallback is unsafe for dynamic pnpm filters and beta metadata',
    )
  }
  const entries = Array.isArray(extraResources) ? extraResources : config.extraResources
  if (!Array.isArray(entries)) {
    throw new Error(
      'createPreparedSourceDescriptor requires resolved config.extraResources (beforePack must pass options.packager.config)',
    )
  }
  const treeMaps = new Map()
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || typeof entry.from !== 'string' || typeof entry.to !== 'string')
      continue
    const destination = normalizeTreePath(entry.to)
    let treeName = null
    let destinationPrefix = ''
    for (const candidate of RUNTIME_TREE_NAMES) {
      if (destination === candidate) {
        treeName = candidate
        destinationPrefix = ''
        break
      }
      if (destination.startsWith(`${candidate}/`)) {
        treeName = candidate
        destinationPrefix = destination.slice(candidate.length + 1)
        break
      }
    }
    if (treeName === null) continue
    const sourceRoot = join(desktopDir, ...normalizeTreePath(entry.from).split('/'))
    if (!existsSync(sourceRoot)) continue
    if (!treeMaps.has(treeName)) treeMaps.set(treeName, new Map())
    const treeMap = treeMaps.get(treeName)
    const filter = createExtraResourcesFilter(sourceRoot, entry.filter)
    const visit = relative => {
      const directory = relative === '' ? sourceRoot : join(sourceRoot, relative)
      for (const child of sortedEntries(directory)) {
        const relativePosix = relative === '' ? child.name : `${relative}/${child.name}`
        const full = join(sourceRoot, relativePosix)
        const stat = lstatSync(full)
        if (stat.isSymbolicLink()) throw new Error(`runtime tree must not contain symlinks: ${relativePosix}`)
        if (stat.isDirectory()) {
          // Prune directories the FileMatcher rejects (e.g. vendor/dsh/patches
          // for the exact top-level filter), avoiding a full redundant walk.
          if (filter(full, stat)) visit(relativePosix)
          continue
        }
        if (!stat.isFile()) throw new Error(`runtime tree contains non-regular file: ${relativePosix}`)
        if (!filter(full, stat)) continue
        const targetPath = destinationPrefix === '' ? relativePosix : `${destinationPrefix}/${relativePosix}`
        if (treeMap.has(targetPath)) throw new Error(`duplicate prepared runtime tree path: ${treeName}/${targetPath}`)
        treeMap.set(targetPath, {
          path: targetPath,
          bytes: stat.size,
          sha256: sha256File(full),
          executable: (stat.mode & 0o111) !== 0,
        })
      }
    }
    visit('')
  }
  const trees = {}
  for (const name of RUNTIME_TREE_NAMES) {
    const map = treeMaps.get(name)
    if (map === undefined) throw new Error(`missing runtime tree: ${name}`)
    trees[name] = [...map.values()].sort((a, b) => a.path.localeCompare(b.path))
  }
  const packageJsonConfig = config
  const asar = {}
  for (const relative of PACKAGED_ASAR_REQUIRED) {
    const full = join(asarRoot, ...relative.split('/'))
    if (!existsSync(full)) continue
    const stat = lstatSync(full)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`app.asar member must be a regular file: ${relative}`)
    let bytes = readFileSync(full)
    if (relative === 'package.json')
      bytes = Buffer.from(electronBuilderMainPackageJson(bytes.toString('utf8'), packageJsonConfig))
    asar[relative] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  return { version: RUNTIME_TREE_DESCRIPTOR_VERSION, trees, asar }
}

/** Write the pre-pack (prepared source) descriptor; beforePack runs after
 * build:desktop/bundle:dsh pruning and before electron-builder copies/signs
 * extraResources. Requires the resolved electron-builder config so dynamic pnpm
 * native filters and beta extraMetadata are reflected. It is sealed in app.asar
 * and compared by afterPack/verify. */
export function writeSourceRuntimeDescriptor({ desktopDir, outFile, extraResources, config, asarRoot } = {}) {
  const descriptor = createPreparedSourceDescriptor({ desktopDir, extraResources, config, asarRoot })
  const target = outFile ?? join(desktopDir, ...SOURCE_RUNTIME_DESCRIPTOR_RELATIVE.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(descriptor, undefined, 2)}\n`)
  return descriptor
}

/**
 * Compare the pre-pack source tree descriptor with the packaged descriptor:
 * membership and executable bits must match exactly; non-PE bytes/sha256 must
 * match exactly. PE files may change bytes after electron-builder signing; when
 * `comparePeBytes` is true (unsigned staging/verification) their bytes/sha256
 * are also compared. Signed builds rely on Authenticode verification and the
 * afterPack/afterSign descriptor because electron-builder signs extraResources
 * during copy (before afterPack runs).
 */
export function verifyPreparedSourceDescriptor(
  sourceDescriptor,
  packagedDescriptor,
  { checkExecutable = process.platform !== 'win32', comparePeBytes = false } = {},
) {
  const problems = []
  if (
    sourceDescriptor === null ||
    typeof sourceDescriptor !== 'object' ||
    sourceDescriptor.version !== RUNTIME_TREE_DESCRIPTOR_VERSION
  ) {
    return [
      `prepared source runtime descriptor has unsupported shape/version: ${JSON.stringify(sourceDescriptor?.version)}`,
    ]
  }
  const treeNames =
    packagedDescriptor?.trees !== null && typeof packagedDescriptor?.trees === 'object'
      ? Object.keys(packagedDescriptor.trees)
      : []
  for (const name of treeNames) {
    const source = sourceDescriptor.trees?.[name]
    const packaged = packagedDescriptor.trees?.[name]
    if (!Array.isArray(source) || !Array.isArray(packaged)) {
      problems.push(`prepared source runtime descriptor is missing tree ${name}`)
      continue
    }
    const sourceByPath = new Map(source.map(entry => [entry.path, entry]))
    const packagedByPath = new Map(packaged.map(entry => [entry.path, entry]))
    for (const [path, expected] of sourceByPath) {
      const actual = packagedByPath.get(path)
      if (actual === undefined) {
        problems.push(`prepared source file is missing from package: ${name}/${path}`)
        continue
      }
      if (checkExecutable && expected.executable !== actual.executable) {
        problems.push(`prepared source executable bit changed in package: ${name}/${path}`)
      }
      const bytesOrShaChanged = expected.bytes !== actual.bytes || expected.sha256 !== actual.sha256
      if (isPePath(path)) {
        if (comparePeBytes && bytesOrShaChanged)
          problems.push(`prepared source PE bytes changed while packaging: ${name}/${path}`)
      } else if (bytesOrShaChanged) {
        problems.push(`prepared source file bytes changed while packaging: ${name}/${path}`)
      }
    }
    for (const path of packagedByPath.keys()) {
      if (!sourceByPath.has(path)) problems.push(`packaged file was not in prepared source: ${name}/${path}`)
    }
  }
  return problems
}

/** Write the full packaged descriptor next to app.asar; returns it. */
export function writePackagedRuntimeDescriptor({
  resourcesDir,
  asarPath = join(resourcesDir, 'app.asar'),
  env = process.env,
} = {}) {
  const descriptor = createPackagedRuntimeDescriptor({ resourcesDir, asarPath, env })
  const target = runtimeDescriptorPath(resourcesDir)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(descriptor, undefined, 2)}\n`)
  return descriptor
}

function verifyUnpackedEntries(descriptorEntries, { asarPath, unpackedDir }) {
  const problems = []
  if (!Array.isArray(descriptorEntries)) return ['runtime descriptor is missing the unpacked file inventory']
  const expected = new Map()
  for (const entry of descriptorEntries) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry.path !== 'string' ||
      entry.path === '' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(entry.sha256)
    ) {
      problems.push('runtime descriptor unpacked file inventory contains an invalid entry')
      continue
    }
    if (expected.has(entry.path)) problems.push(`runtime descriptor has duplicate unpacked file ${entry.path}`)
    expected.set(entry.path, entry)
  }
  const entries = readAsarEntries(asarPath)
  const unpackedEntries = new Map([...entries].filter(([, entry]) => entry?.unpacked === true))
  for (const [path, entry] of unpackedEntries) {
    if (entry.link !== undefined) {
      problems.push(`unpacked ASAR entry is a link: ${path}`)
      continue
    }
    const recorded = expected.get(path)
    if (recorded === undefined) {
      problems.push(`runtime descriptor is missing unpacked file ${path}`)
      continue
    }
    const physical = physicalPath(unpackedDir, path)
    if (!existsSync(physical)) {
      problems.push(`unpacked ASAR entry is missing on disk: ${path}`)
      continue
    }
    const stat = lstatSync(physical)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      problems.push(`unpacked ASAR entry is not a regular file: ${path}`)
      continue
    }
    if (recorded.bytes !== stat.size || recorded.sha256 !== sha256File(physical)) {
      problems.push(`unpacked ASAR entry bytes changed: ${path}`)
      continue
    }
    // electron-builder signs asar.unpacked PE files after writing the ASAR header,
    // so PE header hashes describe pre-sign bytes; afterSign also refreshes the
    // shared-texture JSON records beside those addons. The descriptor tracks
    // final signed bytes; other unpacked files (launcher/package.json) must still
    // match the ASAR header integrity record.
    const nativeTextureDir = path.startsWith('lib/native/win32-x64/')
    if (!isPePath(path) && !nativeTextureDir) {
      const headerHash = entry.integrity?.algorithm === 'SHA256' ? entry.integrity.hash : null
      if (headerHash === null) problems.push(`unpacked ASAR entry has no SHA256 integrity record: ${path}`)
      else if (headerHash !== recorded.sha256) problems.push(`unpacked ASAR entry header hash changed: ${path}`)
    }
  }
  for (const path of expected.keys()) {
    if (!unpackedEntries.has(path))
      problems.push(`unpacked descriptor file is not marked unpacked in app.asar: ${path}`)
  }
  if (existsSync(unpackedDir)) {
    const visit = relative => {
      for (const entry of sortedEntries(relative === '' ? unpackedDir : join(unpackedDir, relative))) {
        const path = relative === '' ? entry.name : `${relative}/${entry.name}`
        const full = join(unpackedDir, path)
        const stat = lstatSync(full)
        if (stat.isSymbolicLink()) {
          problems.push(`app.asar.unpacked must not contain symlink: ${path}`)
          continue
        }
        if (stat.isDirectory()) {
          visit(path)
          continue
        }
        if (!unpackedEntries.has(path)) {
          problems.push(
            `${isPePath(path) ? 'unpacked PE' : 'app.asar.unpacked file'} is not marked unpacked in app.asar: ${path}`,
          )
        }
      }
    }
    visit('')
  } else {
    problems.push('missing app.asar.unpacked directory')
  }
  return problems
}

/**
 * Verify the packed required app.asar members against the source-side digest
 * in the prepared source descriptor. The main package.json digest is the
 * electron-builder post-cleanup form recorded at beforePack time.
 */
export function verifyPackagedAsarMembers({ asarPath, sourceDescriptor } = {}) {
  const problems = []
  const expected = sourceDescriptor?.asar
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) {
    return ['prepared source runtime descriptor is missing app.asar member digests']
  }
  let asar
  try {
    asar = require('@electron/asar')
  } catch (error) {
    return [`unreadable app.asar for member digest check: ${error instanceof Error ? error.message : String(error)}`]
  }
  for (const relative of PACKAGED_ASAR_REQUIRED) {
    const entry = expected[relative]
    if (
      entry === null ||
      typeof entry !== 'object' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(entry.sha256)
    ) {
      problems.push(`prepared source runtime descriptor is missing app.asar member digest: ${relative}`)
      continue
    }
    let bytes
    try {
      // Descriptor keys use '/', but @electron/asar splits the directory
      // returned by path.dirname on path.sep when descending into the archive.
      bytes = asar.extractFile(asarPath, join(...relative.split('/')))
    } catch {
      problems.push(`missing packaged app.asar member: ${relative}`)
      continue
    }
    if (bytes.length !== entry.bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
      problems.push(`packaged app.asar member bytes changed: ${relative}`)
    }
  }
  return problems
}

/**
 * Whether electron-builder signing credentials/config are present. ExtraResources
 * PE files are signed by the builder's CopyFileTransformer during copy, before
 * afterPack; only unsigned staging can byte-compare prepared vs packaged PE.
 */
export function shouldComparePreparedPeBytes({ env: environment = process.env, packager } = {}) {
  return !isWindowsSigningConfigured({ env: environment, packager })
}

export function isWindowsSigningConfigured({ env: environment = process.env, packager } = {}) {
  const options = packager?.platformSpecificBuildOptions ?? {}
  const winOptions = packager?.config?.win ?? {}
  const signtool = options.signtoolOptions ?? {}
  const config = packager?.config ?? {}
  // electron-builder's WinPackager reads these under platformSpecificBuildOptions
  // (config.win); accept config.win/top-level fallbacks when a caller supplies a
  // partial packager stub, but an explicit platform option wins.
  const signExecutable = options.signExecutable ?? winOptions.signExecutable ?? config.signExecutable
  const signAndEditExecutable =
    options.signAndEditExecutable ?? winOptions.signAndEditExecutable ?? config.signAndEditExecutable
  if (signExecutable === false || signAndEditExecutable === false) return false
  return Boolean(
    environment.CSC_LINK ||
    environment.CSC_KEY_PASSWORD ||
    environment.WIN_CSC_LINK ||
    environment.WIN_CSC_KEY_PASSWORD ||
    options.cscLink ||
    options.cscKeyPassword ||
    config.cscLink ||
    config.cscKeyPassword ||
    signtool.certificateFile ||
    signtool.certificateSubjectName ||
    signtool.certificateSha1 ||
    signtool.sign ||
    options.azureSignOptions ||
    config.azureSignOptions,
  )
}

/**
 * Combined packaged runtime verification used by afterPack/afterSign and
 * verify-windows-pack. Reads resources/runtime-tree.json, compares the four
 * extraResources trees, the prepared source descriptor and the ASAR member /
 * unpacked inventories.
 */
export function verifyPackagedRuntimeIntegrity({
  resourcesDir,
  asarPath = join(resourcesDir, 'app.asar'),
  expectedCommit = null,
  comparePreparedPeBytes = false,
} = {}) {
  let descriptor = null
  try {
    descriptor = JSON.parse(readFileSync(runtimeDescriptorPath(resourcesDir), 'utf8'))
  } catch (error) {
    return {
      problems: [
        `missing or unreadable runtime descriptor ${RUNTIME_TREE_DESCRIPTOR_RELATIVE}: ${error instanceof Error ? error.message : String(error)}`,
      ],
      descriptor: null,
    }
  }
  const problems = verifyRuntimeTreeDescriptor(descriptor, { roots: runtimeTreeRootsForResources(resourcesDir) })
  try {
    const asar = require('@electron/asar')
    const sourceDescriptor = JSON.parse(
      asar.extractFile(asarPath, join(...SOURCE_RUNTIME_DESCRIPTOR_RELATIVE.split('/'))).toString('utf8'),
    )
    problems.push(
      ...verifyPreparedSourceDescriptor(sourceDescriptor, descriptor, {
        comparePeBytes: comparePreparedPeBytes === true,
      }),
    )
    problems.push(...verifyPackagedAsarMembers({ asarPath, sourceDescriptor }))
  } catch (error) {
    problems.push(
      `missing or unreadable prepared source runtime descriptor ${SOURCE_RUNTIME_DESCRIPTOR_RELATIVE}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const build = descriptor?.build
  if (build !== undefined) {
    if (build === null || typeof build !== 'object' || Array.isArray(build)) {
      problems.push('runtime descriptor build traceability must be an object')
    } else {
      if (!(build.commit === null || (typeof build.commit === 'string' && /^[0-9a-f]{40}$/u.test(build.commit)))) {
        problems.push('runtime descriptor build commit must be null or a 40-hex SHA')
      }
      if (!(build.dirty === null || typeof build.dirty === 'boolean')) {
        problems.push('runtime descriptor build dirty must be null or a boolean')
      }
      if (expectedCommit !== null && expectedCommit !== undefined && String(expectedCommit).trim() !== '') {
        const expected = String(expectedCommit).trim().toLowerCase()
        if (!/^[0-9a-f]{40}$/u.test(expected)) problems.push('expected build commit must be a 40-hex SHA')
        else if (build.commit !== expected)
          problems.push(
            `runtime descriptor build commit ${JSON.stringify(build.commit)} does not match expected ${expected}`,
          )
        if (build.dirty !== false) problems.push('runtime descriptor build dirty must be false for a release build')
      }
    }
  } else if (expectedCommit !== null && expectedCommit !== undefined && String(expectedCommit).trim() !== '') {
    problems.push('runtime descriptor is missing build commit/dirty traceability')
  }
  try {
    problems.push(
      ...verifyUnpackedEntries(descriptor.unpacked, { asarPath, unpackedDir: join(resourcesDir, 'app.asar.unpacked') }),
    )
  } catch (error) {
    problems.push(
      `unreadable app.asar for unpacked identity check: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { problems, descriptor }
}
