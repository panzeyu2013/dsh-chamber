/**
 * verify-runtime-plugin-patches.mjs - 运行期插件补丁（client-plugin-patches）的**真实锚点门**。
 *
 * WHY. The page-level runtime patch table (packages/renderer/src/client-plugin-patches.ts) is
 * applied at load time to a per-entry anchor-miss policy: each registered anchor must appear
 * exactly once in the SERVED bundle text, or the row applies its `anchorMiss` policy
 * (`refuse` -> bundle-load-failed; `degrade-unpatched` -> untouched script path + console
 * diagnostic, CORE official rows only). The renderer unit suite can only validate the table
 * against synthetic fixtures; the published artifact ships inside the bundled runtime
 * (packages/desktop/vendor/dsh/node_modules) and never enters the repository. This gate closes
 * that gap: it reads the ACTUAL bundled payload, applies every registered patch, and re-runs
 * the same anchor contract on both the raw artifact text and the upstream serving transform
 * (combo script shape). Pin drift is FAIL-CLOSED for every entry, degrade entries included:
 * `degrade-unpatched` absorbs a load-time remote/local runtime line skew, it never exempts the
 * pinned artifact from being re-anchored.
 *
 * TABLE COVERAGE. The gate verifies EVERY entry the table currently registers against the real
 * payload; it cannot notice an entry that was DELETED (a shrunk table still verifies its
 * remaining rows and would pass). That opposite direction is compensated by the renderer unit
 * suite's table lock (packages/renderer/test/lifecycle/client-plugin-patches.test.ts
 * asserts the registered package IDs and failure policies).
 *
 * SKIP SEMANTICS. A source-only checkout has no bundled runtime yet (bundle:dsh not run), so a
 * missing payload is a LOUD skip (exit 0): the upgrade pipeline must stay runnable before the
 * runtime leg exists. --require turns EVERY skip into a hard failure (even when other entries
 * were verified): a partially materialized payload must not pass the packaging/release leg.
 *
 * Usage: node scripts/upstream/verify/verify-runtime-plugin-patches.mjs [--vendor-root <path>] [--require] [--check] [--refresh] [--help]
 *   --vendor-root <path>  runtime vendor root (default packages/desktop/vendor/dsh); the payload
 *                         is resolved as <root>/node_modules/<packageId>/lib/client.js
 *   --require             a missing payload is a failure (exit 1) instead of a loud skip
 *   --help / -h           print this usage
 * Exit codes: 0 pass (or loud skip) - 1 red - 2 usage error.
 *
 * WRITER SEMANTICS. Read-only by default. --refresh is the only writer (the pin-upgrade step
 * that regenerates the committed manifest from the real payload); it re-runs the same anchor/
 * apply/probe/wiring gate first, so a drifted or partially materialized payload can never be
 * written as committed evidence. The manifest write is atomic (same-directory temp + rename):
 * a failed or interrupted write leaves the committed file byte-identical. --refresh and --check
 * are mutually exclusive (usage error); the manual upgrade order is
 * --require -> --refresh -> --check --require.
 *
 * CI/pin-upgrade-pipeline run it after the runtime leg (bundle:dsh); the per-pin procedure also
 * names it (upstream-touchpoints section 7).
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
export const ROOT = join(HERE, '../../..')
export const DEFAULT_VENDOR_ROOT = 'packages/desktop/vendor/dsh'
export const PATCH_MODULE = 'packages/renderer/src/client-plugin-patches.ts'
export const MANIFEST_MODULE = 'packages/renderer/src/runtime-plugin-patch-manifest.generated.ts'

/** Generated-manifest path for one repo root. */
export function manifestPath(root = ROOT) {
  return join(root, MANIFEST_MODULE)
}

/** Renderer patch module URL (module-scope so tests can point the gate at a fixture copy). */
export function patchModuleUrl(root = ROOT) {
  return pathToFileURL(join(root, PATCH_MODULE)).href
}

/** Count non-overlapping literal occurrences of one string. */
export function countOccurrences(text, needle) {
  let count = 0
  let at = text.indexOf(needle)
  while (at >= 0) {
    count += 1
    at = text.indexOf(needle, at + needle.length)
  }
  return count
}

/**
 * The only packages allowed to opt into the core-row `degrade-unpatched` anchor-miss policy
 * (design 09 §4). Independently spelled here so a typo in the patch table's package id cannot
 * silently widen the degrade surface: the two spellings must agree or this gate is red.
 */
export const DEGRADE_ALLOWED_PACKAGE_IDS = Object.freeze(['@deepseek-ai/dsh-client-ui-sidebar-documentpreview'])

/**
 * Validate one patch-table entry's shape (pure; the gate and the unit suite share it).
 * @param patch - one entry of CLIENT_PLUGIN_PATCHES
 * @param label - diagnostic prefix
 * @returns {string[]} problems; empty means the entry is usable
 */
export function validatePatchEntry(patch, label) {
  const problems = []
  if (typeof patch?.packageId !== 'string' || patch.packageId === '') {
    problems.push(label + ': packageId must be a non-empty string')
  }
  const anchors = patch?.anchorTexts
  if (!Array.isArray(anchors) || anchors.length === 0) {
    problems.push(label + ': patch carries no anchorTexts (registry shape drift)')
  } else if (patch.anchors !== anchors.length) {
    problems.push(
      label + ': patch.anchors ' + String(patch.anchors) + ' !== anchorTexts.length ' + String(anchors.length),
    )
  }
  if (patch?.anchorMiss !== 'refuse' && patch?.anchorMiss !== 'degrade-unpatched') {
    problems.push(
      label + ': invalid anchorMiss ' + JSON.stringify(patch?.anchorMiss) + ' (expected refuse|degrade-unpatched)',
    )
  } else if (patch.anchorMiss === 'degrade-unpatched' && !DEGRADE_ALLOWED_PACKAGE_IDS.includes(patch.packageId)) {
    problems.push(
      label +
        ': degrade-unpatched is reserved for the core official row(s) ' +
        DEGRADE_ALLOWED_PACKAGE_IDS.join(', ') +
        ' (got ' +
        String(patch.packageId) +
        ')',
    )
  }
  const probe = patch?.probe
  if (
    probe === undefined ||
    typeof probe !== 'object' ||
    probe === null ||
    typeof probe.token !== 'string' ||
    probe.token === '' ||
    !Number.isInteger(probe.count) ||
    probe.count < 1
  ) {
    problems.push(label + ': patch carries no valid probe { token, count } (registry shape drift)')
  }
  return problems
}

/**
 * Approximate reproduction of the upstream serving transform (the host's combo-script writer:
 * vendor/harness-checkout/packages/client/modules/src/index.ts — prepareSource strips the
 * per-module sourceURL/sourceMappingURL trailers, and the combo writer appends the resource
 * separator plus the combo sourceMappingURL trailer). NOT byte-faithful: the real writer keeps
 * the source body's trailing ';' and the separator as two lines ('…}});\n;\n//# sourceMappingURL=…')
 * while this helper normalizes them to one ('…}};\n//# sourceMappingURL=…'). Every registered
 * anchor lives mid-body, so the trailer-zone difference cannot move an anchor, and the raw side
 * of the same check remains the real artifact byte for byte. The patch gate must hold on BOTH
 * raw and served text.
 * @param raw - raw published bundle text
 * @returns the served combo-script shape for a single-resource bundle
 */
export function toServedComboText(raw) {
  const stripped = String(raw)
    .replace(/\/\/# sourceMappingURL=.*$/m, '')
    .replace(/\/\/# sourceURL=.*$/m, '')
    .replace(/\s+$/u, '')
  return stripped + ';\n' + '//# sourceMappingURL=/plugins/??<combo>.js.map&rev=verify\n'
}

/**
 * Verify one registered patch against one bundle text: explicit anchor counts, fail-closed
 * apply, structural re-check, per-entry probe count, compile check, and two drift controls
 * (mutated/duplicated anchors must be refused). Pure: no I/O so the unit suite can drive it
 * with fixtures; the entry's shape (anchorMiss/probe/allowlist) is validated by
 * {@link validatePatchEntry} in the gate.
 * @param patch - one entry of CLIENT_PLUGIN_PATCHES
 * @param text - raw or served bundle text
 * @param label - diagnostic prefix
 * @returns {{ problems: string[], patched: string | null }}
 */
export function verifyPatchText(patch, text, label) {
  const problems = []
  const anchors = patch.anchorTexts ?? []
  if (!Array.isArray(anchors) || anchors.length === 0) {
    problems.push(label + ': patch carries no anchorTexts (registry shape drift)')
    return { problems, patched: null }
  }
  anchors.forEach((anchor, index) => {
    const count = countOccurrences(text, anchor)
    if (count !== 1)
      problems.push(
        label + ': anchor ' + (index + 1) + '/' + anchors.length + ' matched ' + count + ' times (expected exactly 1)',
      )
  })
  const patched = patch.apply(text)
  if (patched === null) {
    problems.push(label + ': apply refused the text (fail-closed contract violated or anchor shape drifted)')
    return { problems, patched: null }
  }
  for (const anchor of anchors) {
    if (patched.includes(anchor)) problems.push(label + ': anchor survived the rewrite')
  }
  const probe = patch.probe
  if (probe === undefined || typeof probe.token !== 'string' || !Number.isInteger(probe.count)) {
    problems.push(label + ': patch carries no valid probe declaration (registry shape drift)')
  } else {
    const probeCount = countOccurrences(patched, probe.token)
    if (probeCount !== probe.count) {
      problems.push(
        label + ': patched text carries ' + probe.token + ' ' + probeCount + ' times (expected ' + probe.count + ')',
      )
    }
  }
  try {
    new Function(patched)
  } catch (error) {
    problems.push(label + ': patched text does not compile: ' + error.message)
  }
  const first = anchors[0]
  const corrupted = text.replace(first, first.slice(0, -1) + ' ')
  if (corrupted === text || patch.apply(corrupted) !== null)
    problems.push(label + ': a mutated anchor was not refused (drift control lost)')
  if (patch.apply(text + '\n;' + text) !== null)
    problems.push(label + ': duplicated anchors were not refused (drift control lost)')
  return { problems, patched }
}

/**
 * Resolve the raw payload path for one patch package id.
 * @param vendorRoot - runtime vendor root (repo-relative or absolute)
 * @param packageId - npm package id
 * @returns absolute payload path
 */
export function payloadPath(vendorRoot, packageId) {
  return join(vendorRoot, 'node_modules', packageId, 'lib', 'client.js')
}

/** Manifest header + type (stable: the freshness diff must only show artifact evidence). */
export const MANIFEST_HEADER = [
  '/**',
  ' * GENERATED client-plugin runtime patch manifest (source/payload/marker/retire four',
  ' * sections per registered entry). Do not hand-edit: verify-runtime-plugin-patches.mjs',
  ' * --refresh regenerates the artifact evidence from the real bundled payload; --check',
  ' * (bundle:dsh tail + CI) fails when this file is stale. Source anchors/marker/retire',
  ' * are copied from runtime-plugin-patch-sources.ts, so all four sections describe the',
  ' * same rows.',
  ' */',
  '',
  '/** One registered runtime patch row with its per-pin artifact evidence. */',
  'export interface RuntimePluginPatchManifestEntry {',
  '  readonly packageId: string',
  "  readonly source: { readonly anchors: readonly string[]; readonly anchorMiss: 'refuse' | 'degrade-unpatched' }",
  '  readonly payload: {',
  '    readonly rawBytes: number',
  '    readonly servedBytes: number',
  '    readonly rawAnchorCounts: readonly number[]',
  '    readonly servedAnchorCounts: readonly number[]',
  '    readonly applies: boolean',
  '  }',
  '  readonly marker: { readonly token: string; readonly count: number }',
  '  readonly retire: { readonly condition: string }',
  '}',
  '',
].join('\n')

/**
 * Render the generated manifest from measured rows (deterministic: numbers/literals only).
 * @param {Array<object>} rows - collection order = patch table order.
 * @returns {string} the complete generated TypeScript module text.
 */
export function renderManifest(rows) {
  const literalArray = values => 'Object.freeze([' + values.map(value => JSON.stringify(value)).join(', ') + '])'
  const numberArray = values => 'Object.freeze([' + values.map(value => String(value)).join(', ') + '])'
  const entries = rows
    .map(row =>
      [
        '  Object.freeze({',
        '    packageId: ' + JSON.stringify(row.packageId) + ',',
        '    source: Object.freeze({ anchors: ' +
          literalArray(row.anchors) +
          ' as readonly string[], anchorMiss: ' +
          JSON.stringify(row.anchorMiss) +
          ' }),',
        '    payload: Object.freeze({ rawBytes: ' +
          String(row.rawBytes) +
          ', servedBytes: ' +
          String(row.servedBytes) +
          ', rawAnchorCounts: ' +
          numberArray(row.rawAnchorCounts) +
          ', servedAnchorCounts: ' +
          numberArray(row.servedAnchorCounts) +
          ', applies: ' +
          String(row.applies) +
          ' }),',
        '    marker: Object.freeze({ token: ' +
          JSON.stringify(row.marker.token) +
          ', count: ' +
          String(row.marker.count) +
          ' }),',
        '    retire: Object.freeze({ condition: ' + JSON.stringify(row.retire) + ' }),',
        '  }),',
      ].join('\n'),
    )
    .join('\n')
  return (
    MANIFEST_HEADER +
    'export const RUNTIME_PLUGIN_PATCH_MANIFEST: readonly RuntimePluginPatchManifestEntry[] = [\n' +
    entries +
    '\n]\n'
  )
}

/**
 * Write the generated manifest atomically: a same-directory temp file plus rename, so a crash
 * or a failed write can never leave a truncated committed manifest. The temp name is
 * per-process; the optional third argument is the test seam for the failure path.
 * @param {string} file - committed manifest path
 * @param {string} content - complete generated module text
 * @param {string} [tempFile] - temp path (defaults to <file>.tmp-<pid>)
 */
export function writeFileAtomic(file, content, tempFile = file + '.tmp-' + process.pid) {
  try {
    writeFileSync(tempFile, content)
    renameSync(tempFile, file)
  } catch (error) {
    try {
      rmSync(tempFile, { force: true })
    } catch {
      /* the original failure is the one to report */
    }
    throw error
  }
}

/**
 * One generated-manifest row. SINGLE FIELD SOURCE: runGate returns these rows for --refresh
 * and collectManifestRows returns the same shape, so adding a payload-evidence field cannot
 * update one writer path and miss the other (see the UTF-8 byteLength change).
 * @param {object} patch - one CLIENT_PLUGIN_PATCHES entry
 * @param {string} raw - raw published bundle text
 * @param {string} served - upstream served combo-script text
 * @param {boolean} applies - the patch applied on both raw and served text
 * @returns {object} generated-manifest row
 */
function manifestRow(patch, raw, served, applies) {
  const anchors = patch.anchorTexts
  return {
    packageId: patch.packageId,
    anchors,
    anchorMiss: patch.anchorMiss,
    rawBytes: Buffer.byteLength(raw, 'utf8'),
    servedBytes: Buffer.byteLength(served, 'utf8'),
    rawAnchorCounts: anchors.map(anchor => countOccurrences(raw, anchor)),
    servedAnchorCounts: anchors.map(anchor => countOccurrences(served, anchor)),
    applies,
    marker: patch.probe,
    retire: patch.reason,
  }
}

/**
 * Measure the current bundled payload for every registered patch without running the anchor
 * contract (the unit suite's evidence collector; runGate shares the same manifestRow fields
 * for --refresh). A missing payload is reported, never silently shrunk away.
 * @param {{ root?: string, vendorRoot?: string }} [options] - repo root + runtime vendor root.
 * @returns {Promise<{ missing: string[], rows: Array<object> }>}
 */
export async function collectManifestRows({ root = ROOT, vendorRoot = DEFAULT_VENDOR_ROOT } = {}) {
  const patchModule = await import(patchModuleUrl(root))
  const resolvedRoot = resolve(root, vendorRoot)
  const rows = []
  const missing = []
  for (const patch of patchModule.CLIENT_PLUGIN_PATCHES) {
    const file = payloadPath(resolvedRoot, patch.packageId)
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      missing.push(patch.packageId)
      continue
    }
    const served = toServedComboText(raw)
    rows.push(manifestRow(patch, raw, served, patch.apply(raw) !== null && patch.apply(served) !== null))
  }
  return { missing, rows }
}

/** CLI argument parser; problems are usage errors (exit 2). */
export function parseArgs(argv) {
  const flags = { require: false, check: false, refresh: false, help: false }
  const problems = []
  let vendorRoot = DEFAULT_VENDOR_ROOT
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') {
      flags.help = true
      continue
    }
    if (argument === '--require') {
      flags.require = true
      continue
    }
    if (argument === '--check') {
      flags.check = true
      continue
    }
    if (argument === '--refresh') {
      flags.refresh = true
      continue
    }
    if (argument === '--vendor-root') {
      vendorRoot = argv[index + 1]
      if (vendorRoot === undefined || vendorRoot === '' || vendorRoot.startsWith('-')) {
        problems.push('--vendor-root needs a path')
        vendorRoot = DEFAULT_VENDOR_ROOT
      }
      index += 1
      continue
    }
    problems.push('unknown argument ' + argument)
  }
  // --refresh writes the committed manifest; --check only compares it. Accepting both would
  // silently prefer one branch (the old behaviour ignored --check), so this is a usage error.
  if (flags.check && flags.refresh) {
    problems.push('--check and --refresh are mutually exclusive (--refresh writes the manifest, --check compares it)')
  }
  return { vendorRoot, ...flags, problems }
}

export const USAGE = [
  'Usage: node scripts/upstream/verify/verify-runtime-plugin-patches.mjs [--vendor-root <path>] [--require] [--check] [--refresh] [--help]',
  '',
  '  --vendor-root <path>  runtime vendor root (default ' +
    DEFAULT_VENDOR_ROOT +
    '); payload = <root>/node_modules/<packageId>/lib/client.js',
  '  --require             ANY missing payload is a failure (exit 1), not only when none is found',
  '  --check               also fail when the generated manifest is stale (bundle:dsh tail)',
  '  --refresh             regenerate the manifest from the real payload (pin-upgrade writer;',
  '                        mutually exclusive with --check; runs the anchor/apply gate first)',
  '  --help / -h           print this usage',
  '',
  'Verifies every registered runtime client-plugin patch against the real bundled payload:',
  'raw artifact text AND the upstream served combo shape: each anchor exactly once, apply ok,',
  'per-entry probe token/count, patched text compiles, and mutated/duplicated anchors are',
  'refused. Entry shape is checked too: invalid anchorMiss/probe, or degrade-unpatched on a',
  'package outside the core allowlist, is a failure. Pin drift is fail-closed for every entry.',
  'Read-only except --refresh (the pin-upgrade writer).',
].join('\n')

/**
 * Run the gate (I/O boundary; unit suites drive the pure helpers instead).
 * @param {{ root?: string, vendorRoot?: string, requirePayload?: boolean, checkManifest?: boolean }} options
 * @returns {Promise<{ code: number, lines: string[], rows: Array<object> }>} rows are the
 *   generated-manifest rows measured for the SAME payload reads (--refresh renders these,
 *   so it never re-reads the payload).
 */
export async function runGate({
  root = ROOT,
  vendorRoot = DEFAULT_VENDOR_ROOT,
  requirePayload = false,
  checkManifest = false,
} = {}) {
  const lines = []
  const rows = []
  const resolvedRoot = resolve(root, vendorRoot)
  const patchModule = await import(patchModuleUrl(root))
  const patches = patchModule.CLIENT_PLUGIN_PATCHES
  if (!Array.isArray(patches) || patches.length === 0) {
    lines.push('x verify-runtime-plugin-patches: the patch table is empty (registry shape drift)')
    return { code: 1, lines, rows }
  }
  const problems = []
  for (const patch of patches) problems.push(...validatePatchEntry(patch, 'entry ' + String(patch?.packageId)))
  let verified = 0
  let skipped = 0
  for (const patch of patches) {
    const url = '/api/i/verify' + '/plugins/??' + patch.packageId + '/client.js&rev=verify'
    const found = patchModule.findClientPluginPatch(url)
    if (found === null || found.packageId !== patch.packageId) {
      problems.push(
        'registry wiring: findClientPluginPatch(' + patch.packageId + ') did not return the registered patch',
      )
      continue
    }
    if (patchModule.findClientPluginPatch('/api/i/verify/plugins/??a/client.js&rev=1,b/client.js&rev=1') !== null) {
      problems.push('registry wiring: a batch combo URL must not match a single-id patch')
    }
    const file = payloadPath(resolvedRoot, patch.packageId)
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      skipped += 1
      lines.push('! verify-runtime-plugin-patches: SKIP ' + patch.packageId + ' payload missing: ' + file)
      lines.push(
        '  (source-only checkout or bundle:dsh not run; the gate is a loud skip' +
          (requirePayload ? ' but --require makes it fatal' : '') +
          ')',
      )
      continue
    }
    const rawProblems = verifyPatchText(patch, raw, patch.packageId + ' [raw]')
    const served = toServedComboText(raw)
    const servedProblems = verifyPatchText(patch, served, patch.packageId + ' [served]')
    problems.push(...rawProblems.problems, ...servedProblems.problems)
    rows.push(manifestRow(patch, raw, served, rawProblems.patched !== null && servedProblems.patched !== null))
    verified += 1
    lines.push(
      '  ' +
        patch.packageId +
        ': raw ' +
        Buffer.byteLength(raw, 'utf8') +
        ' B, served ' +
        Buffer.byteLength(served, 'utf8') +
        ' B, ' +
        (patch.anchorTexts?.length ?? 0) +
        ' anchors, probe ' +
        patch.probe.token +
        ' x' +
        String(patch.probe.count) +
        ', policy ' +
        patch.anchorMiss +
        ', apply ok',
    )
  }
  // --require means EVERY registered payload must be verifiable: one missing entry is as fatal
  // as none, otherwise a second entry could silently drop out of the pinned-artifact gate.
  if (requirePayload && skipped > 0) {
    problems.push('--require: ' + skipped + ' registered patch payload(s) missing (every entry must be verifiable)')
  }
  // Manifest freshness: the generated artifact evidence must equal a fresh rendering of the
  // SAME payload. Only meaningful when every registered payload was read (a partial payload
  // cannot reproduce the full manifest; --require decides whether that is fatal).
  if (checkManifest && skipped === 0) {
    const expected = renderManifest(rows)
    let actual = null
    try {
      actual = readFileSync(manifestPath(root), 'utf8')
    } catch {
      /* missing below */
    }
    if (actual === null) {
      problems.push('generated manifest missing: ' + manifestPath(root) + ' (run --refresh and commit it with the pin)')
    } else if (actual !== expected) {
      problems.push(
        'generated manifest is stale: ' +
          manifestPath(root) +
          ' differs from a fresh payload rendering (run --refresh and record the new evidence in the same change)',
      )
    }
  } else if (checkManifest && skipped > 0) {
    lines.push('! verify-runtime-plugin-patches: --check skipped the manifest freshness comparison (payload missing)')
  }
  if (problems.length > 0) {
    lines.push('x verify-runtime-plugin-patches: ' + problems.length + ' problem(s)')
    for (const problem of problems) lines.push('  - ' + problem)
    return { code: 1, lines, rows }
  }
  if (verified === 0 && skipped > 0) {
    lines.push(
      requirePayload
        ? 'x verify-runtime-plugin-patches: --require set but no payload was found'
        : '~ verify-runtime-plugin-patches: skipped (no bundled payload in this checkout; run bundle:dsh then re-run)',
    )
    return { code: requirePayload ? 1 : 0, lines, rows }
  }
  lines.push(
    'OK verify-runtime-plugin-patches: ' +
      verified +
      ' patch(es) x raw+served verified; anchors exact, apply ok,' +
      ' drift/duplicate refused, per-entry probe/policy shape valid',
  )
  return { code: 0, lines, rows }
}

const isEntry = isCliEntry(import.meta.url)
if (isEntry) {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log(USAGE)
  } else if (parsed.problems.length > 0) {
    for (const problem of parsed.problems) console.error('[verify-runtime-plugin-patches] ' + problem)
    console.error(USAGE)
    process.exitCode = 2
  } else if (parsed.refresh) {
    // The writer path runs the SAME gate first (without the manifest comparison): anchors,
    // apply, probe shape and registry wiring must pass before any evidence is committed.
    // The gate returns the manifest rows themselves, so the payload is read exactly once.
    const gate = await runGate({ vendorRoot: parsed.vendorRoot, requirePayload: true, checkManifest: false })
    if (gate.code !== 0) {
      for (const line of gate.lines) console.log(line)
      console.error(
        '[verify-runtime-plugin-patches] --refresh refused: payload/anchor/apply contract failed (see gate output above); the committed manifest was left untouched',
      )
      process.exitCode = 1
    } else {
      try {
        writeFileAtomic(manifestPath(), renderManifest(gate.rows))
        console.log('refreshed ' + manifestPath() + ' (' + gate.rows.length + ' row(s))')
      } catch (error) {
        console.error(
          '[verify-runtime-plugin-patches] --refresh write failed: ' +
            (error?.message ?? String(error)) +
            '; the committed manifest was left untouched',
        )
        process.exitCode = 1
      }
    }
  } else {
    const outcome = await runGate({
      vendorRoot: parsed.vendorRoot,
      requirePayload: parsed.require,
      checkManifest: parsed.check,
    })
    for (const line of outcome.lines) console.log(line)
    process.exitCode = outcome.code
  }
}
