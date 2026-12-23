// Only heavyweight implementations move. Keep each plugin, its public exports,
// schemas, services, configuration checks and activation order in the loader.
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { replaceOnce, reviewedEntry } from './packaged-module.mjs'

function clientModules(source) {
  // nearestPackage already parsed the matching manifest. Preserve the regular
  // read for the require.resolve fallback, which only returns a filename.
  let code = replaceOnce(source, 'let name;\n\t\t\t\ttry {', 'let name, manifest;\n\t\t\t\ttry {')
  code = replaceOnce(
    code,
    'name = JSON.parse(readFileSync(candidate, "utf8")).name;',
    'manifest = JSON.parse(readFileSync(candidate, "utf8")); name = manifest.name;',
  )
  code = replaceOnce(
    code,
    'path: candidate,\n\t\t\t\t\tpackageName: name',
    'path: candidate, manifest, packageName: name',
  )
  return replaceOnce(
    code,
    'const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));',
    'const pkg = located.manifest ?? JSON.parse(readFileSync(pkgPath, "utf8"));',
  )
}

function pluginManager(source) {
  let code = replaceOnce(source, 'import { execa } from "execa";', '')
  // Keep the actual child (including its streams, cancellation and pid); an
  // async wrapper around execa() would assimilate the thenable subprocess.
  for (const signature of [
    'namedSpecManifest(dir, spec, options, environment, flags)',
    'runProfilePnpm(context, args, options)',
    'readProfileRegistry(dir, options)',
    'viewProfilePackage(dir, spec, options)',
    'checkGitConnection(spec, dir, options)',
    'readable(repository, dir, options)',
  ]) {
    const start = 'async function ' + signature + ' {'
    code = replaceOnce(code, start, start + '\n\tconst { execa } = await import("execa");')
  }
  return code
}

function webTools(source) {
  // Both dependencies are CommonJS. formatFetchOutput is a synchronous API.
  let code = replaceOnce(
    source,
    'import TurndownService from "turndown";',
    'import { createRequire as converterRequire } from "node:module";',
  )
  code = replaceOnce(code, 'import { gfm } from "@joplin/turndown-plugin-gfm";', '')
  const start = 'const turndown = new TurndownService({'
  code = replaceOnce(
    code,
    start,
    `let converter;
function createConverter() {
  const require = converterRequire(import.meta.url);
  const TurndownService = require("turndown");
  const { gfm } = require("@joplin/turndown-plugin-gfm");
  ${start}`,
  )
  const end = "/**\n* Validate value constraints the schema DSL can't express: a non-blank `url`."
  code = replaceOnce(code, end, 'return turndown;\n}\n' + end)
  return replaceOnce(code, 'turndown.turndown(content)', '(converter ??= createConverter()).turndown(content)')
}

function mcpClient(source, dir) {
  // Move the original ESM imports and their derived constants as one unit.
  // Module evaluation is shared by concurrent callers, including failures.
  const imports = [...source.matchAll(/^import (.+) from "(?:@modelcontextprotocol\/[^"]+|zod)";$/gmu)]
  if (imports.length !== 5) throw new Error('unexpected MCP SDK imports')
  const module = []
  const bindings = []
  let code = source
  for (const [statement, clause] of imports) {
    module.push(statement)
    bindings.push(clause.replace(/^\{ | \}$/gu, ''))
    code = replaceOnce(code, statement, '')
  }
  for (const name of ['SDK_ERROR_CODES', 'reauthorizationCodes', 'ClientRecordSchema', 'GrantSchema']) {
    const start = code.indexOf('const ' + name + ' = ')
    const end = code.indexOf(';\n', start)
    if (start < 0 || end < 0) throw new Error('missing MCP initializer: ' + name)
    const statement = code.slice(start, end + 1)
    module.push(statement)
    bindings.push(name)
    code = replaceOnce(code, statement, '')
  }
  const names = bindings.join(', ')
  module.push('export { ' + names + ' };')
  // The synchronous host (including validate, mount and authorization) stays
  // available immediately. Each asynchronous SDK consumer waits before use.
  for (const start of [
    'async function apply(ctx, config) {',
    'const remaining = () => spec.timeoutMs - (Date.now() - startedAt);',
    'async start() {',
    'return async (args, exec) => {',
  ]) {
    code = replaceOnce(code, start, start + '\n\tif (!Client) await loadMcpSdk();')
  }
  writeFileSync(join(dir, 'chamber-mcp-sdk.mjs'), module.join('\n') + '\n', { flag: 'wx' })
  return (
    code +
    `
let ${names};
async function loadMcpSdk() {
  ({ ${names} } = await import("./chamber-mcp-sdk.mjs"));
}
`
  )
}

// Independent digests allow an unfamiliar module to keep its original behavior.
const plugins = [
  ['dsh-client-modules', '9d03bec09236710c4d0fa395cec11419230ba494d75ca8b94d8f088e4ac02012', clientModules],
  ['dsh-plugin-manager', '38c364fab0d24b29609878cd1d0538cee4c73482ef28947c763a5dd0a1080aca', pluginManager],
  ['dsh-tool-web', '61dea0de88107ed3cd077fd6a8dea1c0dd5f760e492f966e99c6321ce1078127', webTools],
  ['dsh-mcp-client', '2b75e7f32dd32674cc634eaadd62d51a2686c38eafc5cf9504089472cb39cd5b', mcpClient],
]

export function adaptPackagedPlugins(workspace) {
  const adapted = []
  for (const [name, digest, transform] of plugins) {
    const entry = reviewedEntry(workspace, name, digest)
    if (!entry) continue
    writeFileSync(entry.file, transform(entry.source, dirname(entry.file)))
    adapted.push(name)
  }
  return adapted
}
