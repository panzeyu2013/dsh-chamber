#!/usr/bin/env node
/**
 * Windows packaged runtime smoke: run the bundled Python interpreter with -I,
 * import every locked distribution and compare importlib.metadata versions,
 * then run `pip check`. This is the minimum post-package execution gate that
 * structural verify-windows-pack checks cannot provide.
 *
 * Host/Office conversion smoke remains a release-machine acceptance step (see
 * three-way audit G03/G09); this script deliberately stays dependency-free and
 * unit-testable on Linux via its pure plan/parse helpers.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { argv, exit } from 'node:process'
import { isCliEntry } from '../../../scripts/lib/cli.mjs'

/** Distribution -> import module for the locked primary-runtime set. */
export const DISTRIBUTION_IMPORT_MODULES = Object.freeze({
  numpy: 'numpy',
  pandas: 'pandas',
  'python-dateutil': 'dateutil',
  six: 'six',
  tzdata: 'tzdata',
  'python-docx': 'docx',
  'python-pptx': 'pptx',
  openpyxl: 'openpyxl',
  pillow: 'PIL',
  lxml: 'lxml',
  xlsxwriter: 'xlsxwriter',
  pypdf: 'pypdf',
  'typing-extensions': 'typing_extensions',
  'et-xmlfile': 'et_xmlfile',
})

export function normalizeDistributionName(name) {
  return String(name)
    .toLowerCase()
    .replace(/[-_.]+/gu, '-')
}

export function importModuleForDistribution(name) {
  return DISTRIBUTION_IMPORT_MODULES[normalizeDistributionName(name)] ?? null
}

export const PYTHON_IMPORT_CHECK_SCRIPT = [
  'import importlib, importlib.metadata, json, sys',
  'packages = json.loads(sys.argv[1])',
  'failures = []',
  'for dist, spec in packages.items():',
  '    try:',
  '        importlib.import_module(spec["module"])',
  '        actual = importlib.metadata.version(dist)',
  '        if actual != spec["version"]:',
  '            failures.append(dist + ": version " + str(actual) + " != " + str(spec["version"]))',
  '    except Exception as exc:',
  '        failures.append(dist + ": " + type(exc).__name__ + ": " + str(exc))',
  'if failures:',
  '    print("\\n".join(failures), file=sys.stderr)',
  '    sys.exit(1)',
  'print("windows-runtime-smoke: imported " + str(len(packages)) + " locked distributions")',
].join('\n')
/**
 * Build the deterministic smoke commands for a win-unpacked app.
 * @param {{ appDir: string }} options
 * @returns {{ pythonExe: string, packages: Record<string, { version: string, module: string }>, commands: { name: string, command: string, args: string[] }[] }}
 */
export function planWindowsRuntimeSmoke({ appDir }) {
  const runtimeDir = join(appDir, 'resources', 'primary-runtime')
  const manifestPath = join(runtimeDir, 'runtime.json')
  if (!existsSync(manifestPath)) throw new Error(`missing packaged primary-runtime manifest: ${manifestPath}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest?.platform !== 'win32')
    throw new Error(`primary-runtime platform must be win32, got ${JSON.stringify(manifest?.platform)}`)
  if (manifest?.arch !== 'x64')
    throw new Error(`primary-runtime arch must be x64, got ${JSON.stringify(manifest?.arch)}`)
  const pythonExe = join(runtimeDir, 'dependencies', 'python', 'python.exe')
  if (!existsSync(pythonExe)) throw new Error(`missing packaged Windows Python interpreter: ${pythonExe}`)
  const pythonPackages = manifest.pythonPackages
  if (
    pythonPackages === null ||
    typeof pythonPackages !== 'object' ||
    Array.isArray(pythonPackages) ||
    Object.keys(pythonPackages).length === 0
  ) {
    throw new Error('primary-runtime runtime.json has no pythonPackages to import')
  }
  const packages = {}
  const unmapped = []
  for (const [name, version] of Object.entries(pythonPackages)) {
    const module = importModuleForDistribution(name)
    if (module === null) {
      unmapped.push(name)
      continue
    }
    packages[name] = { version: String(version), module }
  }
  if (unmapped.length > 0) throw new Error('windows-runtime-smoke has no import mapping for: ' + unmapped.join(', '))
  return {
    pythonExe,
    packages,
    commands: [
      {
        name: 'import locked Python distributions',
        command: pythonExe,
        args: ['-I', '-c', PYTHON_IMPORT_CHECK_SCRIPT, JSON.stringify(packages)],
      },
      { name: 'pip check', command: pythonExe, args: ['-I', '-m', 'pip', 'check'] },
    ],
  }
}

/**
 * Execute the planned smoke commands. `spawn` is injectable for platform-neutral tests.
 * @returns {{ plan: ReturnType<typeof planWindowsRuntimeSmoke>, results: { name: string, status: number | null }[] }}
 */
export function runWindowsRuntimeSmoke({
  appDir,
  platform = process.platform,
  spawn = spawnSync,
  log = () => {},
} = {}) {
  if (platform !== 'win32') throw new Error('windows-runtime-smoke is Windows-only; pure plan tests run on any host')
  const plan = planWindowsRuntimeSmoke({ appDir })
  const results = []
  for (const step of plan.commands) {
    log('[windows-runtime-smoke] ' + step.name)
    const result = spawn(step.command, step.args, { encoding: 'utf8', timeout: 180_000, windowsHide: true })
    if (result.error) throw result.error
    if (result.stdout) log(result.stdout.trim())
    if (result.stderr) log(result.stderr.trim())
    results.push({ name: step.name, status: result.status })
    if (result.status !== 0) throw new Error(`${step.name} failed (exit ${String(result.status)})`)
  }
  return { plan, results }
}

function main() {
  const args = argv.slice(2)
  const planOnly = args.includes('--plan')
  const appDir = args.find(arg => arg !== '--plan')
  if (appDir === undefined || appDir.startsWith('--')) {
    console.error('usage: windows-runtime-smoke.mjs <win-unpacked> [--plan]')
    return 2
  }
  if (planOnly) {
    const plan = planWindowsRuntimeSmoke({ appDir })
    console.log(
      JSON.stringify(
        {
          pythonExe: plan.pythonExe,
          packages: Object.keys(plan.packages),
          commands: plan.commands.map(step => step.name),
        },
        null,
        2,
      ),
    )
    return 0
  }
  runWindowsRuntimeSmoke({ appDir, platform: process.platform, log: line => console.log(line) })
  console.log('windows-runtime-smoke: PASS')
  return 0
}

if (isCliEntry(import.meta.url, argv[1])) process.exitCode = main()
