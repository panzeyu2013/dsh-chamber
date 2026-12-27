#!/usr/bin/env node
/**
 * verify-opt-in-bundles.mjs — the D2 registration judge.
 *
 * Every official `dsh.bundle` package the pinned vendor tree carries must appear in
 * `scripts/upstream/registry/opt-in-bundles.json` with a disposition that the tree can
 * PROVE. The ledger is the decision record (what chamber registers, what it keeps off,
 * what it does not carry); this gate is the machine check that the record cannot rot:
 *
 *   1. set equality      — ledger packages == the vendor's official bundle packages
 *                          (every non-private package.json declaring dsh.bundle under
 *                          vendor/harness-checkout/packages and public apps/** — the
 *                          installed profile/OPTIONAL/ON_DEMAND/CONNECTOR sets; RETIRED names only
 *                          feed rule 2's upstream-unreleased judgment, they are not
 *                          packages). A new upstream bundle forces a decision.
 *   2. disposition proof — each disposition must follow from the vendor tree:
 *                          default-enabled => a shipped template member;
 *                          not-applicable => non-web template member;
 *                          hidden-by-default => manifest listedByDefault=false (or a
 *                            platform restriction) AND the vendor HIDDEN_BUNDLES does not
 *                            name it (page-hide is hidden-from-plugin-page);
 *                          hidden-from-plugin-page => the vendor plugin-manager
 *                            HIDDEN_BUNDLES names it AND it is an OPTIONAL/ON_DEMAND
 *                            bundle (the page hides it unconditionally; host
 *                            setBundleEnabled and plugin_manager set_bundle still work);
 *                          row-disabled => the package appears in
 *                            packages/control-plane/src/bundle-row-disables.ts;
 *                          unsupported-swift => the row names the reason and the
 *                            electron-textures requirement;
 *                          not-carried => absent from the installation dependencies;
 *                          upstream-unreleased => absent from every official list;
 *                          opt-in-visible => listed and offered switched off, and NOT in
 *                            HIDDEN_BUNDLES.
 *   3. evidence anchors  — every evidence path exists under the vendor checkout and its
 *                          line falls inside the file.
 *   4. default-off       — the derived default-enabled set is exactly the shipped web
 *                          template; nothing else may claim it, and the ledger may not
 *                          carry a `defaultEnabled` field (it is derived, not declared).
 *   5. visibility shape  — `scope` mirrors not-carried and `listedIn` stays in the
 *                          local/gateway host domain with hidden dispositions empty.
 *   6. no manifest patch — the ledger may not carry patch-ish keys: chamber never edits
 *                          the pinned vendor manifests.
 *
 * Usage: node scripts/upstream/verify/verify-opt-in-bundles.mjs [--app <path>] [--json]
 * Exit: 0 clean, 1 violations, 2 unusable input.
 */
import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { isCliEntry } from '../../lib/cli.mjs'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const SHIPPED_TEMPLATE = 'web'

export const DISPOSITIONS = Object.freeze([
  'default-enabled',
  'not-applicable',
  'opt-in-visible',
  'hidden-by-default',
  'hidden-from-plugin-page',
  'row-disabled',
  'unsupported-swift',
  'not-carried',
  'upstream-unreleased',
])

/** Official list names the vendor bundles module exports (arrays of package names). */
const LIST_NAMES = ['OPTIONAL_BUNDLES', 'ON_DEMAND_BUNDLES', 'CONNECTOR_BUNDLES', 'RETIRED_BUNDLES']

/** Extract the quoted package names of one `name = [...]` / `name: [...]` block. */
function arrayBlock(text, name) {
  // Match the DECLARATION (`NAME = [` / `NAME: [`), never a doc-comment mention — the
  // official-bundles docblocks carry markdown links whose brackets would win indexOf.
  const declaration = text.search(new RegExp(name + '\\s*[=:]', 'u'))
  if (declaration === -1) return []
  // Walk the brackets after the declaration and skip the type annotation's empty pair
  // (`readonly string[] = [`, `ReadonlySet<string> = new Set([`): an empty `[]` is a
  // type, the first non-empty bracket is the value array.
  let open = text.indexOf('[', declaration)
  while (open !== -1) {
    const next = text.slice(open + 1).search(/\S/u)
    if (next !== -1 && text[open + 1 + next] !== ']') break
    open = text.indexOf('[', open + 1)
  }
  if (open === -1) return []
  let depth = 0
  let end = open
  for (; end < text.length; end += 1) {
    if (text[end] === '[') depth += 1
    else if (text[end] === ']') {
      depth -= 1
      if (depth === 0) break
    }
  }
  const body = text.slice(open, end)
  return [...body.matchAll(/'([^']+)'/gu)].map(match => match[1])
}

/** Parse the vendor official-bundles module into its lists and profile templates. */
export function parseOfficialBundles(text) {
  const lists = {}
  for (const name of LIST_NAMES) lists[name] = arrayBlock(text, name)
  const templates = {}
  // Read the keys from PROFILE_TEMPLATES. A template may be new or quoted
  // (cua-mcp), and a missing bundles field must never borrow the next one.
  const block = text.match(/export const PROFILE_TEMPLATES\b[^=]*=\s*\{([\s\S]*?)^\}/mu)?.[1] ?? ''
  for (const match of block.matchAll(/^\s*(?:'([^']+)'|"([^"]+)"|([\w$]+)):\s*\{([^{}]*)\}/gmu)) {
    const [, single, double, identifier, fields] = match
    templates[single ?? double ?? identifier] = arrayBlock(fields, 'bundles')
  }
  return { lists, templates }
}

/**
 * Parse the vendor plugin-manager policy module into the page-hidden bundle set.
 * Fails CLOSED: a missing or unparsable HIDDEN_BUNDLES declaration throws (the production
 * wiring turns that into exit 2) instead of judging against an empty set.
 * @param {string} text - the plugin-manager.ts source text.
 * @returns {{ hidden: Set<string> }} the page-hidden package names.
 */
export function parseBundlePolicy(text) {
  if (text.search(/HIDDEN_BUNDLES\s*[=:]/u) === -1) {
    throw new Error(
      'HIDDEN_BUNDLES declaration not found in the vendor plugin-manager module (the page-hide policy shape changed)',
    )
  }
  const hidden = arrayBlock(text, 'HIDDEN_BUNDLES')
  if (hidden.length === 0) {
    throw new Error(
      'HIDDEN_BUNDLES declares no package names in the vendor plugin-manager module (the page-hide policy shape changed)',
    )
  }
  return { hidden: new Set(hidden) }
}

/** Walk the vendor packages tree for official `dsh.bundle` manifests (private fixtures excluded). */
export function scanVendorBundles(
  vendorDir,
  readFile = p => readFileSync(p, 'utf8'),
  readdir = p => readdirSync(p, { withFileTypes: true }),
) {
  const found = []
  const walk = dir => {
    for (const entry of readdir(dir)) {
      if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'dist') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(path)
        continue
      }
      if (entry.name !== 'package.json') continue
      let manifest
      try {
        manifest = JSON.parse(readFile(path))
      } catch {
        continue
      }
      if (manifest?.dsh?.bundle === undefined || manifest.private === true) continue
      found.push({
        package: manifest.name,
        path: relative(vendorDir, path),
        listedByDefault: manifest.dsh.bundle?.listedByDefault,
        platforms: manifest.dsh.bundle?.platforms,
      })
    }
  }
  walk(vendorDir)
  return found
}

/** The repository scan surface: `packages/**` plus public `apps/**` manifests (e.g. a
 *  desktop-host app that declares a dsh.bundle). Private app manifests are filtered by
 *  scanVendorBundles, so the desktop-host fixture does not join the bundle universe. */
export function scanRepositoryBundles(vendorDir, readFile = p => readFileSync(p, 'utf8')) {
  const found = scanVendorBundles(join(vendorDir, 'packages'), readFile)
  const apps = join(vendorDir, 'apps')
  if (existsSync(apps)) found.push(...scanVendorBundles(apps, readFile))
  return found
}

/**
 * Judge the ledger against the vendor facts.
 * @returns violations, each `{ rule, message }`.
 */
export function judge(input) {
  const {
    ledger,
    official,
    vendorBundles,
    cliDeps,
    rowDisablesText,
    officialPolicy,
    readFile,
    evidenceRoot,
    exists = existsSync,
  } = input
  const violations = []
  const fail = (rule, message) => violations.push({ rule, message })
  const ledgerPackages = new Set()
  if (!Array.isArray(ledger.bundles)) return [{ rule: 'ledger-shape', message: 'ledger.bundles must be an array' }]

  // The page-hide policy is an input, never a hardcoded name list; a judge call without it
  // cannot prove a hidden disposition, so it is a shape failure rather than a pass.
  let pageHidden = null
  if (officialPolicy === undefined || !(officialPolicy.hidden instanceof Set)) {
    fail('policy-shape', 'the judge input needs the vendor HIDDEN_BUNDLES policy (parseBundlePolicy)')
  } else {
    pageHidden = officialPolicy.hidden
  }
  const webTemplate = new Set(official.templates[SHIPPED_TEMPLATE] ?? [])
  const optional = new Set(official.lists.OPTIONAL_BUNDLES)
  const onDemand = new Set(official.lists.ON_DEMAND_BUNDLES)
  const connector = new Set(official.lists.CONNECTOR_BUNDLES)
  const allTemplates = new Set(Object.values(official.templates).flat())
  const retired = new Set(official.lists.RETIRED_BUNDLES)
  const officialLists = new Set([...optional, ...onDemand, ...connector, ...retired])

  for (const entry of ledger.bundles) {
    if (typeof entry.package !== 'string' || entry.package === '') {
      fail('ledger-shape', 'a ledger entry has no package name')
      continue
    }
    if (ledgerPackages.has(entry.package)) fail('ledger-shape', `duplicate ledger entry ${entry.package}`)
    ledgerPackages.add(entry.package)
    for (const key of ['patch', 'listedByDefault', 'manifestPatch', 'defaultEnabled']) {
      if (key in entry)
        fail(
          'no-manifest-patch',
          `${entry.package} carries a forbidden key "${key}" (defaultEnabled is derived, manifests are never patched)`,
        )
    }
    // Visibility shape: `scope` says which installation owns the listing (the shipped closure
    // vs the remote instance's own tree) and `listedIn` says which plugin-page hosts surface
    // it. Both are load-bearing here so the ledger cannot drift into free-form prose.
    const REMOTE_DISPOSITIONS = new Set(['not-carried'])
    if (entry.scope !== 'shipped-closure' && entry.scope !== 'remote-owned') {
      fail('visibility-shape', `${entry.package} scope must be 'shipped-closure' or 'remote-owned'`)
    }
    if (REMOTE_DISPOSITIONS.has(entry.disposition) !== (entry.scope === 'remote-owned')) {
      fail(
        'visibility-shape',
        `${entry.package} scope "${entry.scope}" contradicts disposition "${entry.disposition}" (not-carried IS the remote-owned set)`,
      )
    }
    if (!Array.isArray(entry.listedIn)) {
      fail('visibility-shape', `${entry.package} listedIn must be an array`)
    } else {
      for (const host of entry.listedIn) {
        if (host !== 'local' && host !== 'gateway')
          fail('visibility-shape', `${entry.package} listedIn host ${JSON.stringify(host)} is not local/gateway`)
      }
      const hidden = [
        'hidden-by-default',
        'hidden-from-plugin-page',
        'not-carried',
        'upstream-unreleased',
        'not-applicable',
      ]
      if (hidden.includes(entry.disposition) && entry.listedIn.length > 0) {
        fail(
          'visibility-shape',
          `${entry.package} is ${entry.disposition} but claims listedIn ${JSON.stringify(entry.listedIn)}`,
        )
      }
      if (!hidden.includes(entry.disposition) && entry.listedIn.length === 0) {
        fail('visibility-shape', `${entry.package} is ${entry.disposition} but lists no host`)
      }
    }
    if (!DISPOSITIONS.includes(entry.disposition)) {
      fail('disposition', `${entry.package} has unknown disposition ${JSON.stringify(entry.disposition)}`)
      continue
    }
    const manifest = vendorBundles.find(bundle => bundle.package === entry.package)
    if (manifest === undefined) {
      fail('disposition', `${entry.package} is not an official dsh.bundle package in the pinned vendor tree`)
    } else {
      switch (entry.disposition) {
        case 'default-enabled':
          if (!webTemplate.has(entry.package))
            fail(
              'disposition',
              `${entry.package} claims default-enabled but is not a ${SHIPPED_TEMPLATE} template member`,
            )
          break
        case 'not-applicable':
          if (webTemplate.has(entry.package))
            fail('disposition', `${entry.package} claims not-applicable but IS a ${SHIPPED_TEMPLATE} template member`)
          if (!allTemplates.has(entry.package))
            fail('disposition', `${entry.package} claims not-applicable but belongs to no profile template`)
          break
        case 'hidden-by-default':
          // Hidden by an explicit manifest flag, or by a platform restriction that excludes the
          // shipped web platform (the plugin manager hides unsupported-platform bundles too).
          if (
            manifest.listedByDefault !== false &&
            !(Array.isArray(manifest.platforms) && !manifest.platforms.includes('web'))
          ) {
            fail(
              'disposition',
              `${entry.package} claims hidden-by-default but its manifest lists it on web with no other hide reason`,
            )
          }
          // HIDDEN_BUNDLES is the stronger, page-level hide policy: a bundle named there
          // must use hidden-from-plugin-page, not merely hidden-by-default (which only
          // covers the manifest's own default/platform flag).
          if (pageHidden !== null && pageHidden.has(entry.package)) {
            fail(
              'disposition',
              `${entry.package} claims hidden-by-default but the vendor HIDDEN_BUNDLES names it (use hidden-from-plugin-page)`,
            )
          }
          break
        case 'hidden-from-plugin-page':
          // The page filters HIDDEN_BUNDLES unconditionally (card and detail), while the host
          // and the plugin_manager tool still accept the name. Only official opt-in bundles
          // can be hidden this way; a template/connector name is not a user opt-in.
          if (pageHidden === null || !pageHidden.has(entry.package)) {
            fail(
              'disposition',
              entry.package + ' claims hidden-from-plugin-page but the vendor HIDDEN_BUNDLES does not name it',
            )
          }
          if (!optional.has(entry.package) && !onDemand.has(entry.package)) {
            fail(
              'disposition',
              entry.package + ' claims hidden-from-plugin-page but is not an OPTIONAL/ON_DEMAND bundle',
            )
          }
          break
        case 'row-disabled':
          if (!rowDisablesText.includes(entry.package))
            fail('disposition', `${entry.package} claims row-disabled but bundle-row-disables.ts does not name it`)
          break
        case 'unsupported-swift':
          if (!entry.reason?.includes('Swift'))
            fail(
              'disposition',
              `${entry.package} claims unsupported-swift without naming the Swift shell in its reason`,
            )
          if (!Array.isArray(entry.requires) || !entry.requires.includes('electron-textures'))
            fail('disposition', `${entry.package} claims unsupported-swift without requires: ["electron-textures"]`)
          break
        case 'not-carried':
          if (cliDeps.has(entry.package))
            fail('disposition', `${entry.package} claims not-carried but the installation carries it as a dependency`)
          break
        case 'upstream-unreleased':
          if (officialLists.has(entry.package) || allTemplates.has(entry.package))
            fail('disposition', `${entry.package} claims upstream-unreleased but an official list names it`)
          break
        case 'opt-in-visible':
          if (!optional.has(entry.package) && !onDemand.has(entry.package))
            fail('disposition', `${entry.package} claims opt-in-visible but is not an OPTIONAL/ON_DEMAND bundle`)
          if (manifest.listedByDefault === false)
            fail(
              'disposition',
              `${entry.package} claims opt-in-visible but its manifest hides it (listedByDefault=false)`,
            )
          if (pageHidden !== null && pageHidden.has(entry.package))
            fail(
              'disposition',
              `${entry.package} claims opt-in-visible but the vendor HIDDEN_BUNDLES keeps it off the plugin page (use hidden-from-plugin-page)`,
            )
          break
        default:
          break
      }
    }
    // evidence anchors
    if (
      entry.evidence === undefined ||
      typeof entry.evidence.path !== 'string' ||
      typeof entry.evidence.line !== 'number'
    ) {
      fail('evidence', `${entry.package} has no { path, line } evidence`)
      continue
    }
    const absolute = join(evidenceRoot, entry.evidence.path)
    if (!exists(absolute)) {
      fail('evidence', `${entry.package} evidence path does not exist: ${entry.evidence.path}`)
      continue
    }
    const fileLines = readFile(absolute).split('\n')
    const lines = fileLines.length
    if (entry.evidence.line < 1 || entry.evidence.line > lines) {
      fail(
        'evidence',
        `${entry.package} evidence line ${entry.evidence.line} is outside ${entry.evidence.path} (${lines} lines)`,
      )
      continue
    }
    const evidenceLine = fileLines[entry.evidence.line - 1] ?? ''
    const escaped = entry.package.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const namesPackage = new RegExp(`(^|[^A-Za-z0-9_@./-])${escaped}(?=$|[^A-Za-z0-9_@./-])`).test(evidenceLine)
    if (!namesPackage) {
      fail(
        'evidence',
        `${entry.package} evidence line ${entry.evidence.line} of ${entry.evidence.path} does not name the package`,
      )
    }
  }

  // 1. set equality, both directions
  const vendorSet = new Set(vendorBundles.map(bundle => bundle.package))
  for (const pkg of vendorSet)
    if (!ledgerPackages.has(pkg)) fail('set-equality', `vendor bundle ${pkg} is missing from the ledger`)
  for (const pkg of ledgerPackages)
    if (!vendorSet.has(pkg)) fail('set-equality', `ledger package ${pkg} is not a vendor bundle`)

  // 4. default-off: derived, exactly the shipped template
  const declaredDefault = new Set(
    ledger.bundles.filter(entry => entry.disposition === 'default-enabled').map(entry => entry.package),
  )
  for (const pkg of webTemplate)
    if (!declaredDefault.has(pkg))
      fail('default-off', `${pkg} is a ${SHIPPED_TEMPLATE} template member but not recorded default-enabled`)
  for (const pkg of declaredDefault)
    if (!webTemplate.has(pkg))
      fail('default-off', `${pkg} is recorded default-enabled but not in the ${SHIPPED_TEMPLATE} template`)

  return violations
}

/** Check the installed closure and the bundle metadata that controls visibility. */
export function judgePackagedBundles(ledger, vendorBundles, installedBundles) {
  const violations = []
  const available = new Map()
  for (const bundle of installedBundles) {
    if (available.has(bundle.package)) {
      violations.push({ rule: 'app-duplicate-bundle', message: bundle.package })
    }
    available.set(bundle.package, bundle)
  }
  const upstream = new Map(vendorBundles.map(bundle => [bundle.package, bundle]))
  for (const entry of ledger.bundles) {
    const installed = available.get(entry.package)
    available.delete(entry.package)
    const expected = entry.scope === 'shipped-closure' && entry.disposition !== 'upstream-unreleased'
    if (expected !== (installed !== undefined)) {
      violations.push({
        rule: 'app-bundle-closure',
        message: entry.package + (expected ? ' missing from Swift .app' : ' unexpectedly present in Swift .app'),
      })
    }
    if (installed === undefined || !expected) continue
    const source = upstream.get(entry.package)
    if (
      source === undefined ||
      source.listedByDefault !== installed.listedByDefault ||
      !isDeepStrictEqual(source.platforms, installed.platforms)
    ) {
      violations.push({
        rule: 'app-bundle-visibility',
        message: entry.package + ' manifest differs from pinned vendor',
      })
    }
  }
  for (const name of available.keys()) {
    violations.push({ rule: 'app-unclassified-bundle', message: name })
  }
  return violations
}

function within(root, path) {
  const suffix = relative(root, path)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep)
}

/** Inspect the package locations visible to the installed dsh, including earlier shadowing roots. */
export function verifyInstalledBundles(ledger, vendorBundles, runtimeDir) {
  const root = realpathSync(runtimeDir)
  const anchor = realpathSync(join(root, 'node_modules/@deepseek-ai/dsh/package.json'))
  if (!within(root, anchor) || !statSync(anchor).isFile())
    throw new Error('dsh installation anchor is outside the app or is not a file')
  const installed = []
  const selectedManifests = new Map()
  const violations = []
  const fail = (rule, message) => violations.push({ rule, message })
  const searchPaths = createRequire(anchor).resolve.paths('@deepseek-ai/dsh') ?? []
  for (const nodeModules of searchPaths) {
    if (!within(root, nodeModules)) continue
    const scope = join(nodeModules, '@deepseek-ai')
    if (!existsSync(scope)) continue
    for (const entry of readdirSync(scope, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const expectedName = '@deepseek-ai/' + entry.name
      const path = join(scope, entry.name, 'package.json')
      let manifest
      let packageDir
      try {
        const realManifest = realpathSync(path)
        // dsh stops at the first manifest for a name, before reading its bundle metadata.
        if (!selectedManifests.has(expectedName)) selectedManifests.set(expectedName, path)
        if (!within(root, realManifest)) throw new Error('manifest resolves outside the packaged runtime')
        packageDir = realpathSync(join(scope, entry.name))
        if (!within(root, packageDir)) throw new Error('package resolves outside the packaged runtime')
        manifest = JSON.parse(readFileSync(realManifest, 'utf8'))
      } catch (error) {
        if (error.code !== 'ENOENT') fail('app-package-manifest', expectedName + ': ' + error.message)
        continue
      }

      const bundle = manifest?.dsh?.bundle
      if (bundle === undefined) continue
      const selected = selectedManifests.get(expectedName)
      if (selected !== path) {
        fail('app-duplicate-bundle', expectedName + ' is shadowed by ' + relative(root, selected))
        continue
      }
      if (manifest.name !== expectedName) {
        fail('app-bundle-identity', expectedName + ' contains the manifest of ' + String(manifest.name))
        continue
      }
      const declared = typeof bundle?.patch === 'string' ? [bundle.patch] : bundle?.patch
      if (
        !Array.isArray(declared) ||
        declared.length === 0 ||
        declared.some(file => typeof file !== 'string' || file.trim() === '' || isAbsolute(file))
      ) {
        fail('app-bundle-patch', expectedName + ' has no valid relative dsh.bundle.patch entry')
      } else {
        for (const file of declared) {
          try {
            const patch = realpathSync(resolve(packageDir, file))
            if (!within(packageDir, patch) || !statSync(patch).isFile()) throw new Error('not a file inside the bundle')
            accessSync(patch, constants.R_OK)
          } catch (error) {
            fail('app-bundle-patch', expectedName + ' cannot read ' + file + ': ' + error.message)
          }
        }
      }
      installed.push({
        package: expectedName,
        listedByDefault: bundle?.listedByDefault,
        platforms: bundle?.platforms,
      })
    }
  }
  return [...violations, ...judgePackagedBundles(ledger, vendorBundles, installed)]
}

/** Production wiring: real files under the repo root and, when given, the assembled Swift app. */
export function checkRepository(root = ROOT, app) {
  const vendor = join(root, 'vendor/harness-checkout')
  const readFile = path => readFileSync(path, 'utf8')
  const ledger = JSON.parse(readFile(join(root, 'scripts/upstream/registry/opt-in-bundles.json')))
  const official = parseOfficialBundles(readFile(join(vendor, 'packages/util/official-bundles/src/bundles.ts')))
  const officialPolicy = parseBundlePolicy(
    readFile(join(vendor, 'packages/util/official-bundles/src/plugin-manager.ts')),
  )
  const vendorBundles = scanRepositoryBundles(vendor, readFile)
  const cli = JSON.parse(readFile(join(vendor, 'apps/cli/package.json')))
  const cliDeps = new Set([...Object.keys(cli.dependencies ?? {}), ...Object.keys(cli.optionalDependencies ?? {})])
  const rowDisablesText = existsSync(join(root, 'packages/control-plane/src/bundle-row-disables.ts'))
    ? readFile(join(root, 'packages/control-plane/src/bundle-row-disables.ts'))
    : ''
  const violations = judge({
    ledger,
    official,
    vendorBundles,
    cliDeps,
    rowDisablesText,
    officialPolicy,
    readFile,
    evidenceRoot: root,
  })
  if (app === undefined || violations.length > 0) return violations
  return verifyInstalledBundles(ledger, vendorBundles, join(app, 'Contents/Resources/sidecar/vendor/dsh'))
}

function main() {
  let args
  let violations
  try {
    args = parseArgs({ options: { json: { type: 'boolean' }, app: { type: 'string' } } })
    violations = checkRepository(ROOT, args.values.app)
  } catch (error) {
    console.error('verify-opt-in-bundles: cannot read its inputs — ' + String(error))
    process.exit(2)
  }
  if (args.values.json) console.log(JSON.stringify({ violations }, null, 2))
  else if (violations.length === 0)
    console.log(
      args.values.app === undefined
        ? 'verify-opt-in-bundles: ledger covers every official bundle with a provable disposition'
        : 'verify-opt-in-bundles: Swift .app bundle locations, patch entries and visibility match the ledger',
    )
  else {
    for (const violation of violations) console.error(`FAIL [${violation.rule}] ${violation.message}`)
  }
  process.exit(violations.length === 0 ? 0 : 1)
}

if (isCliEntry(import.meta.url)) main()
