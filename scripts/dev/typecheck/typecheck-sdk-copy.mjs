/**
 * Filtered typechecks for programs that compile pinned upstream sources.
 * Run with one target: root, client-web, connection or api-gateway.
 *
 * Why the gate is shaped this way: the pinned dsh workspace is source-only, so
 * resolving a copied package's real imports necessarily pulls vendor source into
 * each TypeScript program. Those dependencies normally compile behind their own
 * project boundaries and emit diagnostics when flattened under this package
 * config. We therefore run the official programs and filter ONLY diagnostics
 * whose source file is inside the pinned vendor checkout. Any diagnostic in the
 * chamber-owned copy, any unexpected path, or a compiler/configuration failure
 * remains fatal. This is deliberately narrower than ignoring a non-zero tsc exit
 * and catches edits to every file listed by the package's projects.
 */
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
const VENDOR_ROOT_PATHS = [join(ROOT, 'vendor', 'harness-checkout'), join(ROOT, 'vendor', 'harness-packages')]
// A git worktree may symlink the vendor submodule to another checkout; tsc
// reports the RESOLVED path, so the vendor tolerance must follow the link or
// every pinned-vendor diagnostic in that program counts as unexpected.
const VENDOR_ROOTS = [
  ...new Set(
    VENDOR_ROOT_PATHS.flatMap(root => {
      try {
        return [root, realpathSync(root)]
      } catch {
        return [root]
      }
    }),
  ),
]
const DIAGNOSTIC = /^(.*)\(\d+,\d+\): error TS\d+:/
const GLOBAL_DIAGNOSTIC = /^error TS\d+:/

/** Is `path` inside `root` (or equal to it)? Both sides are normalized first. */
export function inside(path, root) {
  const candidate = relative(normalize(root), normalize(path))
  return candidate === '' || (!candidate.startsWith('..') && !isAbsolute(candidate))
}

/** Absolute path of a tsc diagnostic target (relative paths resolve from the repo root). */
export function absoluteDiagnosticPath(rawPath) {
  return normalize(isAbsolute(rawPath) ? rawPath : resolve(ROOT, rawPath))
}

/**
 * Split one tsc output into diagnostics (with their continuation lines) and
 * infrastructure lines (anything else that is not blank).
 * @param output - tsc stdout+stderr.
 * @returns {{ diagnostics: Array<{ path: string | undefined, lines: string[] }>, infrastructure: string[] }}
 */
export function parseTypecheckOutput(output) {
  const lines = String(output).split('\n')
  const diagnostics = []
  const infrastructure = []
  let current
  for (const line of lines) {
    const match = DIAGNOSTIC.exec(line)
    if (match !== null) {
      current = { path: absoluteDiagnosticPath(match[1]), lines: [line] }
      diagnostics.push(current)
    } else if (GLOBAL_DIAGNOSTIC.test(line)) {
      current = { path: undefined, lines: [line] }
      diagnostics.push(current)
    } else if (line !== '' && current !== undefined && /^\s/.test(line)) {
      current.lines.push(line)
    } else if (line !== '') {
      infrastructure.push(line)
      current = undefined
    }
  }
  return { diagnostics, infrastructure }
}

/**
 * Evaluate one project's tsc result against the owned copy and the vendor roots.
 * @param result - the spawnSync result (status/error/signal/stdout/stderr).
 * @param ownedRoot - absolute path of the chamber-owned copy.
 * @param options.requireResolvedImports - SDK programs resolve the complete vendor import graph.
 * @returns the crash/ok verdict plus the classified diagnostics.
 */
export function evaluateProject(result, ownedRoot, { requireResolvedImports = false } = {}) {
  // `signal` is null on a normal spawnSync result; the ?? keeps hand-built
  // results (tests) on the same path instead of misreading a missing field as a
  // crash.
  if (result.error !== undefined || (result.signal ?? null) !== null) {
    return {
      crashed: true,
      ok: false,
      reason: result.error ?? 'terminated by ' + String(result.signal),
      diagnostics: [],
      infrastructure: [],
    }
  }
  const { diagnostics, infrastructure } = parseTypecheckOutput(
    String(result.stdout ?? '') + String(result.stderr ?? ''),
  )
  const owned = []
  const vendor = []
  const unexpected = []
  for (const item of diagnostics) {
    if (item.path !== undefined && inside(item.path, ownedRoot)) {
      owned.push(item)
      continue
    }
    // Unresolved imports can erase a shared contract even with clean local call sites.
    const unresolved = requireResolvedImports && /\): error TS(?:2307|2664|2792):/.test(item.lines[0])
    if (!unresolved && item.path !== undefined && VENDOR_ROOTS.some(root => inside(item.path, root))) {
      vendor.push(item)
    } else {
      unexpected.push(item)
    }
  }
  const ok =
    owned.length === 0 &&
    unexpected.length === 0 &&
    infrastructure.length === 0 &&
    !(result.status !== 0 && diagnostics.length === 0)
  return {
    crashed: false,
    ok,
    owned,
    vendor,
    unexpected,
    infrastructure,
    diagnostics,
    lines: String(result.stdout ?? '') + String(result.stderr ?? ''),
  }
}

/**
 * Defuse one **tolerated** vendor-source diagnostic line for the log. The runner
 * annotates a verbatim `<path>(<line>,<col>): error TS####: …` line as a red
 * error, so printing filtered vendor diagnostics in their raw shape keeps a
 * by-design tolerance looking like a failure in the CI annotation panel. The
 * content stays visible (the root gate prints it on purpose); only the
 * machine-readable prefix is re-spaced. Chamber-owned diagnostics are printed
 * raw — a real failure must stay annotatable.
 * @param line - one raw diagnostic line.
 * @returns the line with `(l,c): error TS####:` rewritten to ` · (l,c) error TS#### —`.
 */
export function defuseDiagnosticLine(line) {
  return line.replace(/\((\d+),(\d+)\): (error|warning) (TS\d+):/u, ' · ($1,$2) $3 $4 —')
}

/**
 * Run one tsc program and report it under the shared owned/vendor/unexpected
 * classification. This is the primitive every filtered gate uses, so a new
 * gate with vendor sources in its program is a config argument, not a copy of
 * the filter (a wrong copy is exactly how a real failure goes green).
 * @param options.config - the tsconfig.json to compile.
 * @param options.ownedRoot - absolute directory whose diagnostics are fatal.
 * @param options.label - the gate's log label (e.g. 'typecheck:connection client').
 * @param options.requireResolvedImports - fail on unresolved vendor dependencies or augmentations.
 * @param options.showFiltered - also print the filtered vendor diagnostics' content
 *   (the root gate does: their number and content stay visible instead of silent).
 * @returns true when the program is clean apart from vendor-source diagnostics.
 */
function runTypecheckProgram({ config, ownedRoot, label, showFiltered = false, requireResolvedImports = false }) {
  const result = spawnSync(process.execPath, [TSC, '-p', config, '--noEmit', '--pretty', 'false'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  const outcome = evaluateProject(result, ownedRoot, { requireResolvedImports })
  if (outcome.crashed) {
    console.error(outcome.reason)
    return false
  }
  if (!outcome.ok) {
    for (const item of [...outcome.owned, ...outcome.unexpected]) console.error(item.lines.join('\n'))
    for (const line of outcome.infrastructure) console.error(line)
    if (result.status !== 0 && outcome.diagnostics.length === 0) {
      console.error(outcome.lines.split('\n').filter(Boolean).join('\n'))
    }
    if (showFiltered && outcome.vendor.length > 0) {
      console.error(
        label + ': ' + String(outcome.vendor.length) + ' vendor-source diagnostic(s) filtered (not chamber-owned):',
      )
      for (const item of outcome.vendor) console.error(item.lines.map(defuseDiagnosticLine).join('\n'))
    }
    console.error(
      label +
        ' FAILED — ' +
        String(outcome.owned.length) +
        ' owned, ' +
        String(outcome.unexpected.length) +
        ' unexpected diagnostic(s), ' +
        String(outcome.infrastructure.length) +
        ' compiler output line(s)',
    )
    return false
  }
  if (showFiltered && outcome.vendor.length > 0) {
    console.log(
      label + ': ' + String(outcome.vendor.length) + ' vendor-source diagnostic(s) filtered (not chamber-owned):',
    )
    for (const item of outcome.vendor) console.log(item.lines.map(defuseDiagnosticLine).join('\n'))
  }
  console.log(
    label + ' OK (owned files clean; ' + String(outcome.vendor.length) + ' vendor-source diagnostic(s) filtered)',
  )
  return true
}

const packages = join(ROOT, 'packages')

function copyProjects(target, packageDir, roles = [null]) {
  const ownedRoot = join(packages, packageDir)
  return roles.map(role => ({
    config: join(ownedRoot, role ? `tsconfig.check-${role}.json` : 'tsconfig.json'),
    ownedRoot,
    label: role ? `typecheck:${target} ${role}` : `typecheck:${target}`,
    requireResolvedImports: true,
  }))
}

// The root program imports the upstream boot graph. Keep the filtered diagnostics visible there.
export const programs = {
  root: [{ config: join(ROOT, 'tsconfig.json'), ownedRoot: packages, label: 'typecheck', showFiltered: true }],
  'client-web': copyProjects('client-web', 'dsh-client-web'),
  connection: copyProjects('connection', 'dsh-client-connection', ['client', 'host']),
  'api-gateway': copyProjects('api-gateway', 'dsh-api-gateway', ['client']),
}

if (import.meta.main) {
  const target = process.argv[2]
  if (process.argv.length !== 3 || !Object.hasOwn(programs, target)) {
    console.error(`Usage: node scripts/dev/typecheck/typecheck-sdk-copy.mjs <${Object.keys(programs).join('|')}>`)
    process.exitCode = 2
  } else {
    for (const program of programs[target]) {
      if (!runTypecheckProgram(program)) process.exitCode = 1
    }
  }
}
