/** IPC surface mirror lockstep: preload.cts (the surface contract),
 *  renderer/src/global.d.ts and the settings-connections global.d.ts are hand-mirrored;
 *  METHOD-set AND FIELD-set comparison turns a silent drift into a loud failure. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..', '..', '..', '..')
interface SwiftOnlyAddition {
  channel: string
  key: string
  direction: 'invoke' | 'push'
  namespace: string
  method: string
  reason: string
}
const swiftOnlyAdditions: SwiftOnlyAddition[] = (JSON.parse(
  readFileSync(join(ROOT, 'packages/desktop/bridge-swift-only-additions.json'), 'utf8'),
) as { entries: SwiftOnlyAddition[] }).entries

/** The balanced-brace block of one interface/type declaration. For union
 *  aliases (`type X = | {…} | {…}`) the block spans ALL members: after a
 *  depth-0 closing brace, a `|` continuation keeps the scan going. */
function interfaceBlock(source: string, typeName: string): string {
  // Word-boundary anchored: `ChamberSettings` must not prefix-match
  // `ChamberSettingsStatus`.
  const start = source.search(new RegExp(`\\binterface ${typeName}\\b`))
  const startType = start === -1 ? source.search(new RegExp(`\\btype ${typeName}\\b`)) : start
  assert.notEqual(startType, -1, `${typeName} not found in the source`)
  const open = source.indexOf('{', startType)
  assert.notEqual(open, -1, `${typeName} has no opening brace`)
  let depth = 0
  let end = -1
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) {
        // Union continuation: a `|` right after the brace means more members.
        let j = i + 1
        while (j < source.length && /\s/.test(source[j])) j += 1
        if (source[j] === '|') continue
        end = i
        break
      }
    }
  }
  assert.notEqual(end, -1, `${typeName} has no closing brace`)
  return source.slice(open + 1, end)
}

/** Strip block + line comments so comment prose cannot pollute the scans.
 *  Line comments are stripped only at line START (after optional indentation)
 *  — a `//` inside a string literal must survive. */
// Local variant of the shared stripComments: regex-based block stripping plus line-start-only line comments, so a `//` inside a string literal survives (scripts/dev/test-support/source-text.ts)
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(line => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n')
}

/** Whole-file comment stripper (B12/E8): block/line comments and strings in one state pass.
 *  The regex `stripComments` above is only safe for short balanced interface blocks — over a
 *  whole-file union a slash-star inside a line comment would swallow real code. */
function stripCommentsRobust(text: string): string {
  let out = ''
  let inBlock = false
  let inString: string | null = null
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString !== null) {
      out += ch
      if (ch === '\\' && next !== undefined) {
        out += next
        i += 2
        continue
      }
      if (ch === inString) inString = null
      i += 1
      continue
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      inBlock = true
      i += 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') inString = ch
    out += ch
    i += 1
  }
  return out
}

/** Extract the sorted method names of one interface block. */
function interfaceMethodNames(source: string, interfaceName: string): string[] {
  const names: string[] = []
  for (const line of stripComments(interfaceBlock(source, interfaceName)).split('\n')) {
    const match = /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\??\(/.exec(line)
    if (match !== null) names.push(match[1])
  }
  return names.sort()
}

/** Extract the sorted field names of one interface/type block (covers union
 *  member shapes like `| { ok: true; packages: [...] }`). */
function interfaceFieldNames(source: string, typeName: string): string[] {
  const fields = new Set<string>()
  for (const line of stripComments(interfaceBlock(source, typeName)).split('\n')) {
    const global = /\b([a-zA-Z_][a-zA-Z0-9_]*)\??:/g
    let match: RegExpExecArray | null
    while ((match = global.exec(line)) !== null) fields.add(match[1])
  }
  return [...fields].sort()
}

/** `name: type` signatures of one FLAT interface, type- and optionality-sensitive:
 *  a `string` → `string | null` or a required↔optional drift must fail.
 *  Union-shaped types use interfaceFieldNames. */
function interfaceFieldSignatures(source: string, typeName: string): string[] {
  const signatures: string[] = []
  for (const raw of stripComments(interfaceBlock(source, typeName)).split('\n')) {
    const match = /^([a-zA-Z_][a-zA-Z0-9_]*)(\??):\s*(.+)$/.exec(raw.trim())
    if (match === null) continue
    const type = match[3].replace(/[,;]\s*$/, '').replace(/\s+/g, ' ').trim()
    signatures.push(`${match[1]}${match[2]}:${type}`)
  }
  return signatures.sort()
}

/** Normalized single-line METHOD signatures (`name(params): Return`), type-sensitive (L3);
 *  a multi-line declaration within an interface is surfaced loudly instead of escaping. */
function interfaceMethodSignatures(source: string, typeName: string): string[] {
  const signatures: string[] = []
  for (const raw of stripComments(interfaceBlock(source, typeName)).split('\n')) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const match = /^([a-zA-Z_][a-zA-Z0-9_]*)\((.*)\)\s*:\s*(.+)$/.exec(trimmed)
    if (match === null) {
      throw new Error(
        `${typeName} has a non-single-line member the signature guard cannot see: "${trimmed}"`,
      )
    }
    const params = match[2].replace(/\s+/g, ' ').trim()
    const result = match[3].replace(/[,;]\s*$/, '').replace(/\s+/g, ' ').trim()
    signatures.push(`${match[1]}(${params}):${result}`)
  }
  return signatures.sort()
}

// ---------------------------------------------------------------------------
// The five surfaces with NEITHER a golden nor a mirror comparison
// (systemResume / openIn / deepLink / notifications / badge) join the golden + signature
// matrix. They are the only mirrors naming their inline payloads differently, so the
// helpers below normalize exactly that difference — local type expansion, field-order /
// separator unification, dropped parameter names — and nothing else: removed or renamed
// members, parameter types, return types and field retypes still fail.
// ---------------------------------------------------------------------------

/** Locally declared interfaces and type aliases of one source file, mapped to
 *  their inline text form (`{ member; member }` / union literal). */
function localTypeDeclarations(source: string): Map<string, string> {
  const declarations = new Map<string, string>()
  for (const match of source.matchAll(/\binterface ([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    declarations.set(match[1], `{ ${splitMembers(stripComments(interfaceBlock(source, match[1]))).join('; ')} }`)
  }
  for (const match of source.matchAll(/\btype ([A-Za-z_][A-Za-z0-9_]*) =([^\n]*)/g)) {
    const body = match[2].trim()
    // An object-shaped alias opens a block on its own line — reuse the balanced
    // scan so nested members survive; every other alias is a single-line union.
    declarations.set(match[1], body === '' || body.startsWith('{')
      ? `{ ${splitMembers(stripComments(interfaceBlock(source, match[1]))).join('; ')} }`
      : body)
  }
  return declarations
}

/** Replace every locally declared type reference in `text` by its declaration
 *  (`NotificationKind` → `'complete' | …`), recursively, cycle-safe. */
function expandLocalTypes(text: string, declarations: Map<string, string>, seen: Set<string> = new Set()): string {
  let out = text
  for (const [name, body] of declarations) {
    if (seen.has(name) || !new RegExp(`\\b${name}\\b`).test(out)) continue
    const nested = new Set([...seen, name])
    out = out.replace(new RegExp(`\\b${name}\\b`, 'g'), () => expandLocalTypes(body, declarations, nested))
  }
  return out
}

/** Canonical type text: inline object literals get sorted, `;`-unified members
 *  (innermost first, so nesting survives) and all whitespace collapses. */
function canonicalTypeText(text: string): string {
  let out = text
  for (let pass = 0; pass < 8; pass += 1) {
    const next = out.replace(/\{([^{}]*)\}/g, (_all, inner: string) => {
      const members = inner.split(/[;\n]/).map(member => member.replace(/\s+/g, ' ').trim()).filter(member => member !== '')
      return `{ ${members.sort().join('; ')} }`
    })
    if (next === out) break
    out = next
  }
  return out.replace(/\s+/g, ' ').trim()
}

/** Split on a separator that sits outside every bracket pair. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const char of text) {
    if ('{([<'.includes(char)) depth += 1
    else if ('})]>'.includes(char)) depth -= 1
    if (char === separator && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  parts.push(current)
  return parts.map(part => part.trim()).filter(part => part !== '')
}

/** Split an interface/type-literal block into member declarations. A boundary
 *  is a newline or `;` at bracket depth 0 — so a multi-line inline object
 *  literal stays part of its own member instead of being mis-read as two. */
function splitMembers(block: string): string[] {
  const members: string[] = []
  let depth = 0
  let current = ''
  for (const char of block) {
    if ('{([<'.includes(char)) depth += 1
    else if ('})]>'.includes(char)) depth -= 1
    if (depth <= 0 && (char === '\n' || char === ';')) {
      if (current.trim() !== '') members.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  if (current.trim() !== '') members.push(current.trim())
  return members
}

/** One normalized method declaration: parameter TYPES in order (names are not
 *  part of a structural contract) plus the return type. */
interface SurfaceMethodEntry {
  name: string
  parameters: string[]
  result: string
}

/** Normalized method declarations of one block: `;`/newline-separated members
 *  with named types expanded and inline literals canonicalized. A non-method
 *  member is surfaced LOUDLY (never skipped). */
function blockMethodEntries(source: string, block: string): SurfaceMethodEntry[] {
  const declarations = localTypeDeclarations(source)
  const entries: SurfaceMethodEntry[] = []
  for (const member of splitMembers(stripComments(block))) {
    const name = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/.exec(member)
    if (name === null) {
      throw new Error(`non-method member the surface signature guard cannot compare: "${member}"`)
    }
    const open = member.indexOf('(', name[1].length)
    let depth = 0
    let close = -1
    for (let i = open; i < member.length; i += 1) {
      if (member[i] === '(') depth += 1
      else if (member[i] === ')') {
        depth -= 1
        if (depth === 0) { close = i; break }
      }
    }
    const rest = close === -1 ? '' : member.slice(close + 1).trim()
    if (!rest.startsWith(':')) {
      throw new Error(`${name[1]} has no single-line parameter list / return type: "${member}"`)
    }
    entries.push({
      name: name[1],
      parameters: splitTopLevel(member.slice(open + 1, close), ',').map(parameter => {
        const named = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*\??\s*:\s*([\s\S]+)$/.exec(parameter)
        return canonicalTypeText(expandLocalTypes(named === null ? parameter : named[2], declarations))
      }),
      result: canonicalTypeText(expandLocalTypes(rest.slice(1).trim(), declarations)),
    })
  }
  return entries
}

/** Normalized signatures of the methods declared in one block: `name(T1, T2): R`. */
function blockMethodSignatures(source: string, block: string): string[] {
  return blockMethodEntries(source, block)
    .map(entry => `${entry.name}(${entry.parameters.join(', ')}): ${entry.result}`)
    .sort()
}

/** Normalized method signatures of a named interface/type-literal declaration. */
function surfaceMethodSignatures(source: string, typeName: string): string[] {
  return blockMethodSignatures(source, interfaceBlock(source, typeName))
}

/** Normalized `name?: T` field signatures of one block (named types expanded,
 *  inline literals canonicalized — so `kind: NotificationKind` and the
 *  renderer's inline union compare equal). */
function blockFieldSignatures(source: string, block: string): string[] {
  const declarations = localTypeDeclarations(source)
  const signatures: string[] = []
  for (const member of splitMembers(stripComments(block))) {
    const match = /^([a-zA-Z_][a-zA-Z0-9_]*)(\??)\s*:\s*([\s\S]+)$/.exec(member)
    if (match === null) throw new Error(`non-field member the payload guard cannot compare: "${member}"`)
    signatures.push(`${match[1]}${match[2]}: ${canonicalTypeText(expandLocalTypes(match[3], declarations))}`)
  }
  return signatures.sort()
}

/** Normalized field signatures of a named interface/type-literal declaration. */
function typeFieldSignatures(source: string, typeName: string): string[] {
  return blockFieldSignatures(source, interfaceBlock(source, typeName))
}

/** The balanced `{…}` block following the first occurrence of `marker`. */
function blockAfter(source: string, marker: string): string {
  const at = source.indexOf(marker)
  assert.notEqual(at, -1, `marker not found in the source: ${marker}`)
  const open = source.indexOf('{', at)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, i)
    }
  }
  throw new Error(`unbalanced block after marker: ${marker}`)
}

// A union may wrap before its first member. Keep order and every literal in the comparison.
function typeAliasBody(source: string, typeName: string): string {
  const declaration = new RegExp(`\\btype ${typeName}\\s*=\\s*\\|?\\s*([^\\n]+(?:\\n[ \\t]*\\|[^\\n]+)*)`).exec(source)
  assert.ok(declaration?.[1], `type ${typeName} not found`)
  return declaration[1].replace(/;$/, '').split('|').map(member => member.trim()).join(' |')
}

const preload = readFileSync(join(ROOT, 'packages/desktop/electron/preload.cts'), 'utf8')
const renderer = readFileSync(join(ROOT, 'packages/renderer/src/global.d.ts'), 'utf8')
const settings = readFileSync(join(ROOT, 'packages/dsh-chamber-client-ui-settings-connections/src/global.d.ts'), 'utf8')
const rendererApp = readFileSync(join(ROOT, 'packages/renderer/src/App.tsx'), 'utf8')
const desktopSubscriptions = readFileSync(join(ROOT, 'packages/renderer/src/app-hooks/use-desktop-subscriptions.ts'), 'utf8')

test('system-resume channel name stays in lockstep across all three sites (H2)', async () => {
  // The desktop side is single-sourced in ipc-events.ts; preload.cts is a self-contained
  // single-file build and duplicates the literal on purpose. Pin all three sites so a rename
  // cannot drift silently (anchored on the real subscription call, not a bare includes).
  const { SYSTEM_RESUME_EVENT } = await import('../../ipc-events.ts')
  assert.match(rendererApp, /useDesktopSubscriptions\(\{/, 'App must mount the system-resume subscription')
  assert.ok(
    preload.includes(`ipcRenderer.on('${SYSTEM_RESUME_EVENT}'`),
    'preload.cts no longer subscribes with the same system-resume channel literal as ipc-events.ts',
  )
  assert.ok(
    desktopSubscriptions.includes(`new Event('${SYSTEM_RESUME_EVENT}')`),
    'The desktop subscription hook no longer re-dispatches the same system-resume window event as ipc-events.ts',
  )
})

const transportProvider = readFileSync(join(ROOT, 'packages/desktop/transport-provider.ts'), 'utf8')
const connectionSave = readFileSync(join(ROOT, 'packages/desktop/connection-save.ts'), 'utf8')

/** The IPC *registration* owner split (design 25 §4.1): main.ts owns the
 *  ipcMain.handle(...) registrations while shell-core.installIpcHandlers
 *  registers its channels through the injected registrar, so the send-side references
 *  may sit in any of the three files. Scanning the union (main.ts ∪ shell-core.ts ∪
 *  electron-edges.ts) preserves the lockstep strength: the handle/send sets must still equal
 *  the preload invoke/on sets, handle spellings accept both main-side spellings, and the
 *  per-test text anchors stay anchored to the union rather than one file. */
// R1（装配单源化）后 main 侧名单的唯一来源 = packages/desktop/scripts/main-side-files.mjs
// （与 emit-bridge-manifest.mjs 的扫描面同一份；host-assembly.ts 已收进名单，
// 集合不放宽：原 main.ts 断言逐条仍在，只是来源换成实现真正所在处）。
import { MAIN_SIDE_FILES } from '../../scripts/main-side-files.mjs'
const desktopMain = MAIN_SIDE_FILES
  .map(file => readFileSync(join(ROOT, 'packages/desktop', file), 'utf8'))
  .join('\n')
/** C（v2 §P3-C）：网关 ready/复验/续签注册的认证准入与 scope 派生已收口到
 *  active-registration.ts（唯一提交入口）；源文本锚随实现迁移，不扩大
 *  MAIN_SIDE_FILES 的全局扫描面。 */
const registryProjection = readFileSync(join(ROOT, 'packages/desktop/registry-projection.ts'), 'utf8')
const activeRegistration = readFileSync(join(ROOT, 'packages/desktop/active-registration.ts'), 'utf8')
const statusSubscriptions = readFileSync(join(ROOT, 'packages/desktop/host-transport-subscriptions.ts'), 'utf8')

test('renderer connection target/input/spec mirrors desktop v2 fields including S23', () => {
  assert.match(renderer, /export type TransportKind = 'dsh' \| 'gateway'/, 'renderer target kind must be the normalized v2 union')
  assert.deepEqual(
    interfaceFieldNames(renderer, 'SshInstanceInput'),
    interfaceFieldNames(transportProvider, 'TransportInstanceInput'),
    'renderer input mirror drifted from desktop transport input',
  )
  const projectionFields = new Set(['sshPasswordSet', 'tokenSet', 'passwordSet', 'secretStorage', 'secretStorageUnreadable', 'sourceFingerprint'])
  assert.deepEqual(
    interfaceFieldNames(renderer, 'SshInstanceSpec').filter(field => field !== 'statusOwner' && !projectionFields.has(field)),
    interfaceFieldNames(transportProvider, 'TransportInstanceSpec'),
    'renderer normalized spec mirror drifted from desktop transport spec',
  )
  assert.ok(interfaceFieldNames(renderer, 'SshInstanceSpec').includes('statusOwner'), 'Swift roster carries its transport owner')
  for (const field of projectionFields) {
    assert.ok(interfaceFieldNames(renderer, 'SshInstanceSpec').includes(field), `renderer spec missing ${field}`)
  }
  assert.deepEqual(
    interfaceFieldNames(preload, 'SshInstanceSpec'),
    [...projectionFields].sort(),
    'preload connection projection markers drifted from the renderer contract',
  )
  assert.match(registryProjection, /sshPasswordSet:\s*instance\.transport === 'ssh'\s*&&\s*getSshPassword\(instance\.id\) !== null/,
    'main must project SSH password existence without its value')
})

test('the renderer SshStatusProjection mirrors the desktop transport projection, link shape included', () => {
  // preload.cts aliases the desktop type, so the renderer's hand-written mirror is
  // the only place this shape can drift. Field names AND the nested link shape are
  // compared: renaming linkEpoch passes no gate.
  const names = (block: string): string[] => block
    // Flatten the one nested field object so its members do not masquerade as
    // top-level projection fields.
    .replace(/{[^{}]*}/g, 'object')
    .split('\n')
    .map(line => /^([a-zA-Z_][A-Za-z0-9_]*)\??:/.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map(match => match[1]!)
    .sort()
  const rendererBlock = stripComments(interfaceBlock(renderer, 'SshStatusProjection'))
  assert.deepEqual(
    names(rendererBlock),
    names(stripComments(interfaceBlock(transportProvider, 'TransportStatusProjection'))),
    'renderer SshStatusProjection drifted from transport-provider.ts',
  )
  assert.match(
    rendererBlock.replace(/\s+/g, ' '),
    /link\?: \{ state: 'healthy' \| 'suspect' \| 'down' linkEpoch: number verifiedAt\?: number registrationEpoch\?: number \}/,
    'the renderer must mirror link health, epoch and the optional recovery proof timestamp and committed registration',
  )
  const linkType = stripComments(interfaceBlock(transportProvider, 'TransportLinkProjection')).replace(/\s+/g, ' ')
  assert.match(linkType, /state: 'healthy' \| 'suspect' \| 'down'/)
  assert.match(linkType, /linkEpoch: number verifiedAt\?: number registrationEpoch\?: number/)
})

test('DesktopSshSurface stays in lockstep across preload / renderer mirrors (L3)', () => {
  const authoritative = interfaceMethodNames(preload, 'DesktopSshSurface')
  const swiftMethods = swiftOnlyAdditions.filter(entry => entry.namespace === 'desktopSsh').map(entry => entry.method)
  for (const method of swiftMethods) assert.ok(!authoritative.includes(method), `Swift-only desktopSsh.${method} leaked into preload`)
  assert.deepEqual(interfaceMethodNames(renderer, 'DesktopSshSurface'), [...authoritative, ...swiftMethods].sort(),
    'renderer desktopSsh must expose the shared methods and its registered Swift extensions')
})

test('SshInstancesHealth is a type-identical preload/renderer mirror and instances_health stays declared in both surfaces (L3)', () => {
  // instances_health 的载荷是注册表降级门（degraded/rosterIncomplete）的
  // renderer 侧判定输入；字段名/可选性/类型均有守卫。
  // preload.cts 是权威面，renderer global.d.ts 是手写镜像 —— 一个 '?' 的
  // 漂移就会让「旧生产者缺字段按 false/0 读」的兼容断言在类型面失效。
  const authoritative = interfaceFieldSignatures(preload, 'SshInstancesHealth')
  assert.ok(
    authoritative.includes('degraded:boolean'),
    'preload SshInstancesHealth must keep the required degraded flag',
  )
  assert.deepEqual(
    interfaceFieldSignatures(renderer, 'SshInstancesHealth'),
    authoritative,
    'renderer SshInstancesHealth mirror drifted from preload.cts (field name / optionality / type)',
  )
  // 两个 surface 都必须真的声明 instances_health（方法名锁之外再显式钉一次，
  // 失败信息直接点名哪一侧丢了）。
  const mirrors: Array<[string, string]> = [['preload.cts', preload], ['renderer global.d.ts', renderer]]
  for (const [label, source] of mirrors) {
    assert.ok(
      interfaceMethodNames(source, 'DesktopSshSurface').includes('instances_health'),
      label + ' DesktopSshSurface must declare instances_health',
    )
  }
})

test('UpdateSurface and SettingsSurface match their GOLDEN baselines (L3 golden guard)', () => {
  assert.deepEqual(interfaceMethodNames(preload, 'UpdateSurface'),
    ['check', 'download', 'onChanged', 'openReleasePage', 'restartAndInstall', 'state'].sort())
  assert.deepEqual(interfaceMethodNames(preload, 'SettingsSurface'), ['get', 'onChanged', 'set'].sort())
})

test('DesktopSshSurface matches the GOLDEN baseline — a method deleted from ALL mirrors still fails (L3 golden guard)', () => {
  // Snapshot of the authoritative surface (regenerate deliberately when a
  // method is genuinely removed; a synchronized three-way deletion otherwise
  // stays green in the pairwise comparison above).
  const golden = [
    'config_list', 'connect', 'delete_connection', 'disconnect', 'gateway_plugin_sync', 'host_key_probe', 'host_key_trust', 'instances_get',
    'instances_health', 'is_active', 'local_plugin_list',
    'logs', 'logs_clear', 'onInstancesChanged',
    'onStatusChanged', 'plugin_list', 'recoveryHint', 'restart_service', 'reverify', 'rosterSnapshot', 'seed_host_graph',
    'save_connection', 'set_gateway_password', 'set_gateway_token', 'set_password', 'start_service',
    'status', 'stop_service',
  ].sort()
  assert.deepEqual(interfaceMethodNames(preload, 'DesktopSshSurface'), golden, 'DesktopSshSurface drifted from the golden baseline')
})

test('RuntimeSurface matches the GOLDEN baseline across preload and renderer mirrors (L3 golden guard)', () => {
  // The client-core runtime-management module is the authoritative contract
  // (R4 P3b moved it out of packages/renderer/src); the preload duplicates the
  // interface (single-file build) and the renderer global.d.ts re-exports it.
  // A method removed from ALL mirrors still fails against this golden.
  const runtimeManagement = readFileSync(join(ROOT, 'packages/dsh-chamber-client-core/src/runtime-management.ts'), 'utf8')
  const golden = [
    'applyNow', 'check', 'cleanupVersion', 'clearFailure', 'install', 'onChanged',
    'recoverMetadata', 'resetBuiltin', 'restart', 'restorePreRollback', 'retryApply',
    'retryRestore', 'state',
  ].sort()
  assert.deepEqual(interfaceMethodNames(preload, 'RuntimeSurface'), golden, 'preload RuntimeSurface drifted from the golden baseline')
  assert.deepEqual(interfaceMethodNames(runtimeManagement, 'RuntimeSurface'), golden, 'renderer runtime-management RuntimeSurface drifted from the golden baseline')
  assert.match(renderer, /RuntimeSurface[\s\S]*?}\s*from '@dsh-chamber\/dsh-chamber-client-core\/runtime-management'/, 'renderer global.d.ts must re-export the runtime surface from the client-core face')
})

test('main-owned connection transaction is wired through the preload without returning credentials', () => {
  const credentialFields = interfaceFieldSignatures(connectionSave, 'ConnectionCredentialMutations')
  assert.deepEqual(interfaceFieldSignatures(preload, 'ConnectionCredentialMutations'), credentialFields,
    'preload credential mutations drifted from the main transaction')
  assert.deepEqual(interfaceFieldSignatures(renderer, 'ConnectionCredentialMutations'), credentialFields,
    'renderer credential mutations drifted from the main transaction')
  assert.deepEqual(interfaceFieldNames(renderer, 'SaveConnectionResult'), interfaceFieldNames(preload, 'SaveConnectionResult'),
    'save_connection result drifted across preload/renderer')
  assert.match(preload, /save_connection:\s*\(previousId, input, credentials\)\s*=>\s*ipcRenderer\.invoke\('desktop_ssh_save_connection',\s*\{ previousId, input, credentials \}\)/)
  assert.match(desktopMain, /(?:ipcMain|deps\.ipc)\.handle\(IPC_CHANNELS\.SSH_SAVE_CONNECTION/)
  assert.match(desktopMain, /if \(candidate\.transport === 'ssh'\) return sshProvider\.validateSpec\(candidate\)/,
    'the save IPC must validate the raw transport-keyed input — no pre-v2 normalization')
  assert.match(
    desktopMain,
    /gatewaySessionOriginForUrl\(\s*readyUrl,\s*spec\.spkiPin \?\? undefined,\s*spec\.transport === 'ssh' \? gatewayTunnelAuthority\(spec\.remotePort\) : undefined,\s*gatewaySessionScopeForConnection\(spec\),\s*\)/,
    'save_connection session invalidation must key SSH gateway sessions by the tunneled destination authority, never an SSH alias',
  )
  assert.doesNotMatch(interfaceBlock(renderer, 'SaveConnectionResult'), /sshPassword|gatewayToken|gatewayPassword/,
    'save result must never return credential values')
})

test('legacy credential setters are clear-only and deletion is exact-id in main', () => {
  for (const signature of [
    'set_password(id: string, password: null)',
    'set_gateway_token(id: string, token: null)',
    'set_gateway_password(id: string, password: null)',
  ]) {
    assert.match(preload, new RegExp(signature.replace(/[()]/g, '\\$&')))
    assert.match(renderer, new RegExp(signature.replace(/[()]/g, '\\$&')))
  }
  assert.match(desktopMain, /desktop_ssh_set_password is clear-only/)
  assert.match(desktopMain, /desktop_gateway_set_token is clear-only/)
  assert.match(desktopMain, /desktop_gateway_set_password is clear-only/)
  assert.match(preload, /delete_connection:\s*id\s*=>\s*ipcRenderer\.invoke\('desktop_ssh_delete_connection',\s*\{ id \}\)/)
  assert.match(desktopMain, /(?:ipcMain|deps\.ipc)\.handle\(IPC_CHANNELS\.SSH_DELETE_CONNECTION/)
  assert.match(desktopMain, /deleteConnectionTransaction\(/)
})

test('gateway ready registration and session invalidation use exact connection scope and fail-closed auth decisions', () => {
  // 逻辑已收口到 active-registration.ts：ready/复验/续签共用同一提交入口，scope 与
  // fail-closed 认证准入只在该叶派生一次（源文本锚随单源迁移）。
  assert.match(activeRegistration, /gatewaySessionScopeForConnection\(live\.spec\)/)
  assert.match(activeRegistration, /gatewayRegistrationAuthHeaders\(token, password !== null, cookie, proof\)/)
  assert.match(activeRegistration, /if \(!authorized\.ok\)[\s\S]*revokedOutcome\(request\.id, 'auth-failed'/)
  // The auth-fail branch must route through the recovery DRIVER (bounded, deferred
  // not dropped) and keep both operator messages.
  assert.match(statusSubscriptions, /const handleAuthFailed[\s\S]*authRecovery\.notifyFailure\(id, outcome\.recovery\)/)
  assert.match(statusSubscriptions, /handleAuthFailed\(id, outcome\)/)
  const recovery = readFileSync(join(ROOT, 'packages/desktop/host-gateway-recovery.ts'), 'utf8')
  assert.match(recovery, /gateway session changed before proxy registration; re-authenticating/)
  assert.match(recovery, /gateway session changed again before recovery settled; one deferred re-authentication is armed/)
  assert.match(desktopMain, /invalidateScope\(gatewaySessionScopeForConnection\(spec\)\)/)
  assert.doesNotMatch(desktopMain, /invalidateAuthority\(/, 'remote Host authority is not a credential/session owner')
})

test('UpdateSurface and SettingsSurface stay in lockstep across preload and renderer mirrors (L3)', () => {
  for (const surface of ['UpdateSurface', 'SettingsSurface']) {
    assert.deepEqual(
      interfaceMethodNames(renderer, surface),
      interfaceMethodNames(preload, surface),
      `${surface} renderer mirror drifted`,
    )
    // Method NAMES alone cannot see a return-type/parameter drift — compare
    // full normalized signatures too. preload.cts is the
    // surface contract; renderer global.d.ts must mirror it byte-for-byte in
    // shape. Both are also checked against their golden baselines above.
    assert.deepEqual(
      interfaceMethodSignatures(renderer, surface),
      interfaceMethodSignatures(preload, surface),
      `${surface} renderer mirror method signatures drifted`,
    )
  }
})

// ---------------------------------------------------------------------------
// The five bridge surfaces (`preload.cts` ↔ renderer global.d.ts)
// that had neither a golden nor a mirror comparison now pass the full matrix —
// golden method sets for BOTH mirrors, normalized signature lockstep, and a payload
// golden that also catches a drift synchronized across both mirrors.
// ---------------------------------------------------------------------------

/** The five surfaces this section owns (the rest are covered above). */
const P2_SURFACES = ['SystemResumeSurface', 'OpenInSurface', 'DeepLinkSurface', 'NotificationSurface', 'BadgeSurface']

/** Payload declarations the five surfaces are built from: preload is authoritative and declares all
 *  four; the renderer spells the notification click payload inline inside `onOpen` (covered by the
 *  surface signature matrix below, this golden covers the named leg). */
const P2_PAYLOAD_GOLDEN: Record<string, string[]> = {
  OpenInAppInfo: ['available: boolean', 'displayKind: string', 'id: string', 'remoteCapable: boolean'],
  DeepLinkIntent: ['attempt: number', 'deliveryId: number', 'instanceId: string', 'path: string', 'sourceFingerprint: string'],
  NotificationRequest: [
    'body: string', 'eventKey?: string', "kind: 'complete' | 'ask' | 'request' | 'test'", 'requireHidden: boolean',
    'sessionId: string', 'sourceFingerprint: string', 'sourceId: string', 'title: string',
    // 内容水位：desktop 侧 notifications.ts 与 preload.cts 双侧
    // 可选字段；renderer global.d.ts 必须同步镜像。
    'watermark?: number',
  ],
  NotificationOpenRequest: ['attempt: number', 'deliveryId: number', 'sessionId: string', 'sourceFingerprint: string', 'sourceId: string'],
}

test('the five remaining surfaces match their GOLDEN method baselines in BOTH mirrors (P2 golden guard)', () => {
  const golden: Record<string, string[]> = {
    SystemResumeSurface: ['onResume'],
    OpenInSurface: ['apps', 'open'],
    DeepLinkSurface: ['ack', 'onIntent', 'ready'],
    NotificationSurface: ['ack', 'notify', 'onOpen', 'openSystemSettings', 'ready'],
    BadgeSurface: ['set'],
  }
  for (const surface of P2_SURFACES) {
    const expected = [...golden[surface]].sort()
    assert.deepEqual(interfaceMethodNames(preload, surface), expected,
      `preload.cts ${surface} drifted from the golden baseline`)
    // The renderer leg is deliberately checked against the SAME golden: a
    // method deleted from both mirrors in one commit still fails here.
    assert.deepEqual(interfaceMethodNames(renderer, surface), expected,
      `renderer global.d.ts ${surface} drifted from the golden baseline`)
  }
})

// ---------------------------------------------------------------------------
// Remote Browser v4 (design 28 §7): `forward` is the 11th bridge namespace.
// Its four member names, their normalized single-line signatures and the
// DshChamberBridge field are locked across both mirrors here; the channel
// mapping and payload key sets are locked on the shim leg by
// bridge-shim-surface.test.ts / bridge-shim.test.ts and by
// verify:shim-payload-shape.mjs (preload ↔ shim call sites), and the main-side
// registration is locked by the channel-set + "exactly once" tests below.
// ---------------------------------------------------------------------------
test('the forward surface keeps its four-method contract across preload and renderer mirrors (design 28 §7)', () => {
  const golden = ['list', 'openInBrowser', 'release', 'request']
  assert.deepEqual(interfaceMethodNames(preload, 'ForwardSurface'), golden,
    'preload.cts ForwardSurface drifted from the design 28 §7 API')
  assert.deepEqual(interfaceMethodNames(renderer, 'ForwardSurface'), golden,
    'renderer global.d.ts ForwardSurface drifted from the design 28 §7 API')
  const signatures = [
    'list(input: ForwardListArgs):Promise<ForwardListResult>',
    'openInBrowser(input: ForwardOpenArgs):Promise<ForwardOpenResult>',
    'release(input: ForwardReleaseArgs):Promise<ForwardReleaseResult>',
    'request(input: ForwardRequestArgs):Promise<ForwardRequestResult>',
  ]
  assert.deepEqual(interfaceMethodSignatures(preload, 'ForwardSurface'), signatures,
    'preload.cts ForwardSurface signatures drifted from the locked API')
  assert.deepEqual(interfaceMethodSignatures(renderer, 'ForwardSurface'), signatures,
    'renderer global.d.ts ForwardSurface signatures drifted from the locked API')
  for (const field of interfaceFieldSignatures(preload, 'DshChamberBridge')) {
    if (field.startsWith('forward')) {
      assert.equal(field, 'forward:ForwardSurface', 'DshChamberBridge.forward must stay the ForwardSurface field')
    }
  }
})

test('the sessionTodoMenu surface keeps its two-method contract across preload and renderer (design 25 §5.10)', () => {
  const rendererTodo = readFileSync(join(ROOT, 'packages', 'renderer', 'src', 'session-todo-menu.ts'), 'utf8')
  const golden = ['onOpen', 'publish']
  assert.deepEqual(interfaceMethodNames(preload, 'SessionTodoMenuSurface'), golden,
    'preload.cts SessionTodoMenuSurface drifted from the design 25 §5.10 API')
  assert.deepEqual(interfaceMethodNames(rendererTodo, 'SessionTodoMenuSurface'), golden,
    'renderer session-todo-menu.ts SessionTodoMenuSurface drifted from the design 25 §5.10 API')
  const signatures = [
    'onOpen(callback: (target: SessionTodoMenuTarget) => void):() => void',
    'publish(snapshot: SessionTodoMenuSnapshot):Promise<boolean>',
  ]
  assert.deepEqual(interfaceMethodSignatures(preload, 'SessionTodoMenuSurface'), signatures,
    'preload.cts SessionTodoMenuSurface signatures drifted from the shared contract')
  assert.deepEqual(interfaceMethodSignatures(rendererTodo, 'SessionTodoMenuSurface'), signatures,
    'renderer session-todo-menu.ts SessionTodoMenuSurface signatures drifted from the shared contract')
  for (const field of interfaceFieldSignatures(preload, 'DshChamberBridge')) {
    if (field.startsWith('sessionTodoMenu')) {
      assert.equal(field, 'sessionTodoMenu?:SessionTodoMenuSurface',
        'DshChamberBridge.sessionTodoMenu must stay the optional SessionTodoMenuSurface field')
    }
  }
  for (const typeName of ['SessionTodoMenuTarget', 'SessionTodoMenuItem', 'SessionTodoMenuSnapshot']) {
    assert.deepEqual(interfaceFieldNames(preload, typeName), interfaceFieldNames(rendererTodo, typeName),
      typeName + ' payload fields drifted across the preload/renderer mirrors')
  }
})

test('the five remaining surfaces keep identical normalized signatures across preload and renderer (P2 — type-sensitive drift guard)', () => {
  for (const surface of P2_SURFACES) {
    const authoritative = surfaceMethodSignatures(preload, surface)
    assert.ok(authoritative.length > 0, `${surface} produced no comparable signature — the guard would pass vacuously`)
    // The shipped Swift shim appends one optional file target to Open In.
    // The four-argument workspace call remains the locked preload contract.
    if (surface === 'OpenInSurface') assert.match(interfaceBlock(renderer, surface), /target\?: 'file'/)
    const shared = surface === 'OpenInSurface'
      ? authoritative.map(signature => signature.replace(
        'open(string, string, string, string)', "open(string, string, string, string, 'file')"))
      : authoritative
    assert.deepEqual(surfaceMethodSignatures(renderer, surface), shared,
      `${surface} renderer mirror drifted from the preload contract (parameter types / return type / inline payload shape)`)
  }
  // The bridge itself is part of the same contract: a surface exposed on one
  // side and forgotten on the other must fail loudly. Swift-only A-bridge
  // namespaces (bridge-swift-only-additions.json) extend either the chamber
  // bridge or the existing official desktop carrier, as checked below.
  const bridgeFields = interfaceFieldSignatures(preload, 'DshChamberBridge')
  const desktopCarrierTypes = new Map([
    ['desktopKeyboard', ['keyboard', 'DesktopKeyboardApi']],
    ['desktopShortcuts', ['shortcuts', 'DesktopShortcutsApi']],
  ])
  const desktopFields = stripComments(interfaceBlock(renderer, 'DshDesktopCarrier'))
  const swiftOnlyNamespaces = new Set<string>()
  for (const { namespace, method } of swiftOnlyAdditions) {
    if (namespace === 'desktopSsh') {
      // This namespace is shared. Its method-level extensions are checked above.
      assert.ok(bridgeFields.includes('desktopSsh:DesktopSshSurface'))
      continue
    }
    const carrier = desktopCarrierTypes.get(namespace)
    if (carrier === undefined) {
      swiftOnlyNamespaces.add(namespace)
      continue
    }
    const [field, type] = carrier
    assert.match(desktopFields, new RegExp(`^\\s*readonly ${field}: ${type}$`, 'm'),
      `renderer DshDesktopCarrier must expose ${field}`)
    assert.ok(interfaceMethodNames(renderer, type).includes(method), `${type} must expose ${method}`)
  }
  const rendererBridgeFields = interfaceFieldSignatures(renderer, 'DshChamberBridge')
  const rendererNonSwiftOnly = rendererBridgeFields.filter((field) => {
    const name = field.split(':')[0].replace('?', '')
    return !swiftOnlyNamespaces.has(name)
  })
  assert.deepEqual(
    rendererNonSwiftOnly,
    bridgeFields,
    'DshChamberBridge field set drifted across the preload/renderer mirrors (Swift-only whitelist namespaces exempt)',
  )
  for (const namespace of swiftOnlyNamespaces) {
    assert.equal(
      bridgeFields.some((field) => field.split(':')[0].replace('?', '') === namespace),
      false,
      `preload must not expose the Swift-only A-bridge namespace ${namespace}`,
    )
    assert.ok(
      rendererBridgeFields.some((field) => field.split(':')[0].replace('?', '') === namespace),
      `renderer DshChamberBridge must expose the Swift-only A-bridge namespace ${namespace}`,
    )
  }
  for (const surface of P2_SURFACES) {
    assert.ok(bridgeFields.some(field => field.endsWith(`:${surface}`)),
      `DshChamberBridge must expose ${surface}`)
  }
})

test('the open-in / deep-link / notification payloads pin their exact field signatures (P2 — golden + mirror)', () => {
  const declaresNamedType = (source: string, name: string) =>
    new RegExp(`\\b(?:interface|type) ${name}\\b`).test(source)
  for (const [name, expected] of Object.entries(P2_PAYLOAD_GOLDEN)) {
    assert.deepEqual(typeFieldSignatures(preload, name), expected, `${name} drifted from the golden baseline`)
    if (declaresNamedType(renderer, name)) {
      assert.deepEqual(typeFieldSignatures(renderer, name), expected,
        `${name} renderer mirror drifted from the golden baseline`)
    }
  }
})

test('the notification authority (notifications.ts) and its preload mirror agree on watermark (L14)', () => {
  // notifications.ts 是主进程校验/去重的权威声明；preload.cts 只是类型镜像。
  // 两侧字段集（含可选性标记）必须逐条一致，否则 renderer 侧的类型面与主进程
  // 实际接受的载荷漂移。
  const notifications = readFileSync(join(ROOT, 'packages/desktop', 'notifications.ts'), 'utf8')
  const authority = interfaceFieldSignatures(notifications, 'NotificationRequest')
  assert.ok(
    authority.includes('watermark?:number'),
    'notifications.ts must declare the optional watermark',
  )
  assert.deepEqual(
    interfaceFieldSignatures(preload, 'NotificationRequest'),
    authority,
    'the preload mirror drifted from the main-process notification authority',
  )
  // preload 原样转发 payload：水位校验/缺省语义只在主进程一侧（fail-closed 的
  // 唯一权威），桥不得替 renderer 补默认水位。
  assert.match(preload, /notify: payload => ipcRenderer\.invoke\('dsh-chamber:notify', \{ payload \}\)/)
})

test('the surface signature helper itself detects drift and tolerates the mirror syntax differences (P2 self-honesty)', () => {
  // Before trusting the matrix above, pin what it can and cannot see: a
  // synchronized rewrite must never slip through the normalizations.
  const surface = (body: string) => `interface P { v: string }\ninterface S {\n${body}\n}`
  const baseline = surface([
    "  doThing(payload: P, mode: 'x' | 'y'): Promise<{ ok: true } | { ok: false; error: string }>",
    '  onEvent(callback: (p: P) => void): () => void',
  ].join('\n'))
  const signatures = (source: string) => surfaceMethodSignatures(source, 'S')
  assert.deepEqual(signatures(baseline), [
    "doThing({ v: string }, 'x' | 'y'): Promise<{ ok: true } | { error: string; ok: false }>",
    'onEvent((p: { v: string }) => void): () => void',
  ])
  // 1. A method removed, 2. renamed.
  const withoutOnEvent = surface("  doThing(payload: P, mode: 'x' | 'y'): Promise<{ ok: true } | { ok: false; error: string }>")
  assert.notDeepEqual(signatures(withoutOnEvent), signatures(baseline), 'a removed method must fail')
  assert.notDeepEqual(signatures(baseline.replace('onEvent', 'onEventX')), signatures(baseline), 'a renamed method must fail')
  // 3. Parameter type, 4. return type, 5. payload field type drift.
  const driftedParameter = surface([
    "  doThing(payload: P, mode: 'x' | 'z'): Promise<{ ok: true } | { ok: false; error: string }>",
    '  onEvent(callback: (p: P) => void): () => void',
  ].join('\n'))
  assert.notDeepEqual(signatures(driftedParameter), signatures(baseline), 'a parameter union drift must fail')
  assert.notDeepEqual(signatures(baseline.replace('Promise<{ ok: true } | { ok: false; error: string }>', 'Promise<boolean>')), signatures(baseline),
    'a return type drift must fail')
  assert.notDeepEqual(signatures(baseline.replace('interface P { v: string }', 'interface P { v: number }')), signatures(baseline),
    'a payload field type drift must fail')
  // 6. Field ORDER inside an inline literal is not part of the contract…
  const reordered = surface([
    "  doThing(payload: P, mode: 'x' | 'y'): Promise<{ ok: true } | { error: string; ok: false }>",
    '  onEvent(callback: (p: P) => void): () => void',
  ].join('\n'))
  assert.deepEqual(signatures(reordered), signatures(baseline), 'field order must not be part of the compared signature')
  // …nor is the parameter NAME (the renderer names the notification click
  // listener `listener` where preload says `callback`), nor is a named alias vs
  // the same shape spelled inline across lines (the actual renderer mirror).
  const renamedParam = baseline.replace('callback:', 'listener:')
  assert.deepEqual(signatures(renamedParam), signatures(baseline), 'parameter names are not part of a structural contract')
  const inlineMultiLine = surface([
    "  doThing(payload: P, mode: 'x' | 'y'): Promise<{ ok: true } | {",
    '    error: string',
    '    ok: false',
    '  }>',
    '  onEvent(listener: (p: {',
    '    v: string',
    '  }) => void): () => void',
  ].join('\n'))
  assert.deepEqual(signatures(inlineMultiLine), signatures(baseline),
    'a named alias and its inline multi-line mirror must compare equal')
  // 7. A non-method member is surfaced loudly instead of being skipped.
  assert.throws(() => signatures(surface('  v: string')), /non-method member/)
})

test("the open-in plugin's private bridge face stays a structural subset of the renderer OpenInSurface (P2)", () => {
  // The plugin declares its own loose `window.dshChamber.openIn` face on purpose (it stays
  // out of the renderer global-augmentation merge; a re-export was rejected for pulling that
  // augmentation in). Pin the relationship here so a preload OpenInSurface change cannot pass
  // the plugin's typecheck silently.
  const coordinator = readFileSync(
    join(ROOT, 'packages/dsh-chamber-client-ui-open-in/src/shared/coordinator.ts'),
    'utf8',
  )
  const privateEntries = blockMethodEntries(coordinator, blockAfter(coordinator, 'openIn?:'))
  const publicEntries = blockMethodEntries(renderer, interfaceBlock(renderer, 'OpenInSurface'))
  assert.deepEqual(
    privateEntries.map(entry => entry.name).sort(),
    publicEntries.map(entry => entry.name).sort(),
    'the plugin bridge face no longer mirrors the OpenInSurface method set',
  )
  for (const entry of privateEntries) {
    const publicEntry = publicEntries.find(candidate => candidate.name === entry.name)
    assert.deepEqual(entry.parameters, publicEntry?.parameters,
      `OpenInBridgeSurface.${entry.name} parameter types drifted from OpenInSurface.${entry.name}`)
    // Documented looseness, pinned so it stays DELIBERATE: the plugin never
    // trusts a typed IPC answer, it parses the unknown result itself.
    assert.equal(entry.result, 'Promise<unknown>',
      `OpenInBridgeSurface.${entry.name} must keep consuming the raw IPC answer (Promise<unknown>)`)
  }
})

test('UpdateState and UpdatePhase stay locked between updater.ts and the renderer mirror (L3)', () => {
  // preload.cts imports UpdateState/UpdatePhase from updater.ts (type-only, erased at build), so the
  // desktop side cannot drift; renderer/global.d.ts hand-mirrors them for the settings plugins with no
  // guard. Field signatures are type-sensitive; the phase union compares as alias text.
  const updater = readFileSync(join(ROOT, 'packages/desktop/updater.ts'), 'utf8')
  assert.deepEqual(
    interfaceFieldSignatures(renderer, 'UpdateState'),
    interfaceFieldSignatures(updater, 'UpdateState'),
    'renderer UpdateState mirror drifted from updater.ts',
  )
  assert.equal(
    typeAliasBody(renderer, 'UpdatePhase'),
    typeAliasBody(updater, 'UpdatePhase'),
    'renderer UpdatePhase union drifted from updater.ts',
  )
})

test('interfaceFieldSignatures compares the OPTIONALITY marker — a required↔optional drift fails (A3)', () => {
  // The signature helper itself must be self-honest: dropping the `\??` marker
  // would let a `restartFailureText: string` vs `restartFailureText?: string`
  // drift between updater.ts and the renderer mirror pass silently. Pin the
  // property directly on the helper.
  const required = 'interface X {\n  restartFailureText: string\n}'
  const optional = 'interface X {\n  restartFailureText?: string\n}'
  assert.notDeepEqual(
    interfaceFieldSignatures(required, 'X'),
    interfaceFieldSignatures(optional, 'X'),
    'a required↔optional drift must fail the signature comparison',
  )
  assert.deepEqual(
    interfaceFieldSignatures(optional, 'X'),
    ['restartFailureText?:string'],
    'the optionality marker is part of the compared signature',
  )
  assert.deepEqual(
    interfaceFieldSignatures(required, 'X'),
    ['restartFailureText:string'],
    'a required field keeps the unmarked signature',
  )
})

test('the plugin-manifest projections carry identical FIELD SETS across all three mirrors (L3 — shape drift guard)', () => {
  // preload names them Ssh*; the client mirrors drop the prefix.
  const remotePairs: Array<[string, string, string]> = [
    ['SshRemotePluginManifest', 'RemotePluginManifest', 'RemotePluginManifest'],
    ['SshLocalPluginManifest', 'LocalPluginManifest', 'LocalPluginManifest'],
  ]
  for (const [preloadName, rendererName] of remotePairs) {
    const fields = interfaceFieldNames(preload, preloadName)
    assert.ok(fields.includes('chamber'), `${preloadName} must carry the chamber field`)
    assert.deepEqual(interfaceFieldNames(renderer, rendererName), fields, `${rendererName} mirror drifted`)
  }
})

test('the IPC result unions carry identical FIELD SETS across the mirrors that name them (L3 — union shape drift guard)', () => {
  // Named aliases exist on both sides: preload Ssh* vs client mirrors.
  const aliasPairs: Array<[string, string, string]> = [
    // SshSeedHostGraphResult carries NO cancelled arm: the main-process seed
    // handler has no confirmation dialog or picker to dismiss (design 21 §7
    // open item) — included here so a cancelled widening drifts loudly.
    ['SshSeedHostGraphResult', 'SshSeedHostGraphResult', 'SshSeedHostGraphResult'],
    ['GatewayPluginSyncIpcResult', 'GatewayPluginSyncIpcResult', 'GatewayPluginSyncIpcResult'],
  ]
  for (const [preloadName, rendererName] of aliasPairs) {
    const fields = interfaceFieldNames(preload, preloadName)
    assert.deepEqual(interfaceFieldNames(renderer, rendererName), fields, `${rendererName} renderer mirror drifted`)
  }
  // GatewayPluginSyncIpcResult (design 21 §6.5; the deliberately suffixed IPC twin of
  // gateway-provider's sync result): a discriminated ok-union whose member set is exact —
  // uploaded/skipped ONLY on ok:true, error ONLY on ok:false, no cancelled/wider shape.
  assert.deepEqual(
    interfaceFieldNames(preload, 'GatewayPluginSyncIpcResult'),
    ['error', 'ok', 'skipped', 'uploaded'],
    'gateway_plugin_sync result union must remain exact',
  )
})

test('the apply-result and notification/sessionTodo settings shapes are type-identical across mirrors (L3 — type-sensitive drift guard)', () => {
  // ChamberNotificationSettings (nested under ChamberSettings.notifications).
  const notificationSettings = interfaceFieldSignatures(preload, 'ChamberNotificationSettings')
  assert.deepEqual(
    interfaceFieldSignatures(renderer, 'ChamberNotificationSettings'),
    notificationSettings,
    'ChamberNotificationSettings preload/renderer drifted',
  )
  // ChamberSessionTodoSettings (nested under ChamberSettings.sessionTodo).
  const sessionTodoSettings = interfaceFieldSignatures(preload, 'ChamberSessionTodoSettings')
  assert.deepEqual(
    interfaceFieldSignatures(renderer, 'ChamberSessionTodoSettings'),
    sessionTodoSettings,
    'ChamberSessionTodoSettings preload/renderer drifted',
  )
  // ChamberDebugSettings (nested under ChamberSettings.debug) + ChamberSettingsSupported
  // (the supported capability gates): both were extracted from inline literals, which is
  // exactly when a '?' marker or a field can drift unseen — the nested field names could
  // be swept as part of the enclosing literal, and are not any more.
  for (const name of ['ChamberDebugSettings', 'ChamberSettingsSupported', 'ChamberSystemMemory']) {
    const authoritative = interfaceFieldSignatures(preload, name)
    assert.deepEqual(interfaceFieldSignatures(renderer, name), authoritative,
      name + ' preload/renderer drifted (optional markers included)')
  }
})

test('flat shared interfaces are TYPE-identical across preload and renderer (L3 — not just field names)', () => {
  for (const name of ['ChamberHostPackageState', 'ChamberSettings']) {
    const authoritative = interfaceFieldSignatures(preload, name)
    assert.deepEqual(interfaceFieldSignatures(renderer, name), authoritative, `${name} renderer type drift`)
  }
  const remoteManifest = interfaceFieldSignatures(preload, 'SshRemotePluginManifest')
  assert.deepEqual(interfaceFieldSignatures(renderer, 'RemotePluginManifest'), remoteManifest, 'RemotePluginManifest renderer type drift')
  const localManifest = interfaceFieldSignatures(preload, 'SshLocalPluginManifest')
  assert.deepEqual(interfaceFieldSignatures(renderer, 'LocalPluginManifest'), localManifest, 'LocalPluginManifest renderer type drift')
})

test('the desktop chamber-settings store mirrors preload\'s settings types (L3 — the manual-mirror leg)', () => {
  // preload ↔ renderer is guarded above; the desktop AUTHORITATIVE store mirrors the same
  // shapes as a documented MANUAL mirror with no guard of its own, so it gets the same
  // type-sensitive signature comparison. ChamberSettingsStatus is excluded from the SIGNATURE
  // list (it carries a nested literal; a whole-block line signature would only capture "{"),
  // but its flattened field names are compared below AND its nested debugRuntime member has a
  // dedicated test further down. */
  const store = readFileSync(join(ROOT, 'packages/desktop/chamber-settings.ts'), 'utf8')
  for (const typeName of ['ChamberSettings', 'ChamberNotificationSettings', 'ChamberSessionTodoSettings', 'ChamberDebugSettings', 'ChamberSettingsSupported', 'ChamberSystemMemory']) {
    assert.deepEqual(
      interfaceFieldSignatures(store, typeName),
      interfaceFieldSignatures(preload, typeName),
      `chamber-settings.ts store drifted from preload: ${typeName}`,
    )
  }
  // 注意这里是**摊平**后的名字集合（嵌套字面量的字段名也会进来），不是顶层名——所以它
  // 能挡住「漏字段/改名」，挡不住类型与可选性漂移（那由下面的 debugRuntime 成员比较兜住）。
  assert.deepEqual(
    interfaceFieldNames(store, 'ChamberSettingsStatus'),
    interfaceFieldNames(preload, 'ChamberSettingsStatus'),
    'chamber-settings.ts ChamberSettingsStatus fields drifted from preload',
  )
})

test('the nested debugRuntime read-back stays type-identical across all three mirrors', () => {
  // 嵌套字面量在过去是「外围字面量的一部分」被顺带扫到；提为命名接口后，debugRuntime
  // 的成员（含 reason? 的跨版本可选性）必须显式守卫——否则只改 renderer 那一份
  // （删问号/改字段名/改类型）能全绿通过。
  const store = readFileSync(join(ROOT, 'packages/desktop/chamber-settings.ts'), 'utf8')
  const member = (source: string): string[] =>
    blockFieldSignatures(source, interfaceBlock(source, 'ChamberSettingsStatus'))
      .filter(signature => signature.startsWith('debugRuntime'))
  const preloadMember = member(preload)
  assert.equal(preloadMember.length, 1, 'debugRuntime 成员必须恰好一条（过滤器写错会假绿）')
  assert.deepEqual(member(renderer), preloadMember, 'renderer debugRuntime drifted')
  assert.deepEqual(member(store), preloadMember, 'store debugRuntime drifted')
})

test('the nested system memory snapshot stays type-identical across all three mirrors', () => {
  // D4：ChamberSettingsStatus.system 是**命名接口**（ChamberSystemMemory），不是内联字面量。
  // 命名接口在字段签名比较里会被展开，因此「成员的类型名本身」也要一处改三处的守卫；
  // 同时三份 ChamberSystemMemory 的字段（含 source 的三值联合）必须逐字同形——否则
  // 只改 renderer 那份（删一个 source 值/漏 capturedAt）能全绿通过。
  const store = readFileSync(join(ROOT, 'packages/desktop/chamber-settings.ts'), 'utf8')
  const member = (source: string): string[] =>
    blockFieldSignatures(source, interfaceBlock(source, 'ChamberSettingsStatus'))
      .filter(signature => signature.startsWith('system'))
  const preloadMember = member(preload)
  assert.equal(preloadMember.length, 1, 'system 成员必须恰好一条（过滤器写错会假绿）')
  assert.deepEqual(member(renderer), preloadMember, 'renderer system drifted')
  assert.deepEqual(member(store), preloadMember, 'store system drifted')
  const authoritativeSnapshot = interfaceFieldSignatures(preload, 'ChamberSystemMemory')
  assert.deepEqual(
    authoritativeSnapshot,
    ['availableBytes:number', 'capturedAt:number', 'source:\'proc-meminfo\' | \'os-freemem\' | \'vm-stat\'', 'totalBytes:number'],
    'ChamberSystemMemory 的字段集变了——三处镜像与 system-memory.ts 的 SystemMemorySnapshot 必须同批改',
  )
  assert.deepEqual(interfaceFieldSignatures(renderer, 'ChamberSystemMemory'), authoritativeSnapshot, 'renderer ChamberSystemMemory drifted')
  assert.deepEqual(interfaceFieldSignatures(store, 'ChamberSystemMemory'), authoritativeSnapshot, 'store ChamberSystemMemory drifted')
})

test('settings-connections re-exports the whole IPC face from the renderer (single source of truth, L3)', () => {
  // The settings plugin does not structurally mirror the IPC types — it
  // re-exports them from the renderer's authoritative global.d.ts. Assert the
  // re-export statement covers the critical names.
  const start = settings.indexOf('export type {')
  assert.ok(start !== -1, 'settings-connections must re-export the IPC face')
  // The terminator must be the renderer package's single declared face: a
  // missing terminator would make slice() read to the file end and pass the
  // name checks by accident, so the position is asserted, not assumed.
  const exportEnd = settings.indexOf("} from '@dsh-chamber/renderer/global.d.ts'", start)
  assert.ok(exportEnd !== -1, 'settings-connections must re-export the IPC face from @dsh-chamber/renderer/global.d.ts')
  const exportBlock = settings.slice(start, exportEnd)
  for (const name of ['ConnectionCredentialMutations', 'DesktopSshSurface', 'SaveConnectionResult', 'SshInstanceSpec', 'SshStatusProjection', 'ChamberSettings']) {
    assert.ok(exportBlock.includes(name), `settings-connections must re-export ${name}`)
  }
})

test('ChamberInjectionState / ChamberHostPackageState / ChamberSettings stay in lockstep (L3 — shape drift guard)', () => {
  // ChamberInjectionState union: ok/packages/error must match.
  assert.deepEqual(interfaceFieldNames(preload, 'ChamberInjectionState'), interfaceFieldNames(renderer, 'ChamberInjectionState'), 'ChamberInjectionState preload/renderer drifted')
  assert.deepEqual(interfaceFieldNames(preload, 'ChamberHostPackageState'), interfaceFieldNames(renderer, 'ChamberHostPackageState'), 'ChamberHostPackageState preload/renderer drifted')
  assert.deepEqual(interfaceFieldNames(renderer, 'ChamberSettings'), interfaceFieldNames(preload, 'ChamberSettings'), 'ChamberSettings preload/renderer drifted')
})

// ---------------------------------------------------------------------------
// channel-name lockstep. Main registers every channel through IPC_CHANNELS (single
// source of truth); preload cannot import it and duplicates the literals on purpose.
// Assert: main handle/send sets == preload invoke/on sets, and every preload literal is
// a known IPC_CHANNELS value.
// ---------------------------------------------------------------------------

const { IPC_CHANNELS } = await import('../../ipc-events.ts')

/** Handle-side registration spellings: main.ts owns the ipcMain.handle(...)
 *  registrations, installIpcHandlers registers through deps.ipc.handle(...). The
 *  union counts every registration once. */
const MAIN_HANDLE_CALLS = ['ipcMain.handle', 'deps.ipc.handle']

function mainSideSource(): string {
  return MAIN_SIDE_FILES
    .map(file => readFileSync(join(ROOT, 'packages/desktop', file), 'utf8'))
    .join('\n')
}

/** Channel names of one main-side registration/send call: an IPC_CHANNELS constant
 *  reference (validated against the imported constants) or a raw quoted literal. */
function collectMainChannels(source: string, calls: string | string[]): string[] {
  const spellings = Array.isArray(calls) ? calls : [calls]
  const channels = new Set<string>()
  // Comments must not satisfy or poison the channel scan (a prose example such as
  // `webContents.send(IPC_CHANNELS.X)` would otherwise abort module evaluation).
  const code = stripCommentsRobust(source)
  const pattern = new RegExp(`(?:${spellings.join('|')})\\(\\s*(?:IPC_CHANNELS\\.([A-Z][A-Z0-9_]*)|'([^']*)'|"([^"]*)")`, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(code)) !== null) {
    if (match[1] !== undefined) {
      const key = match[1] as keyof typeof IPC_CHANNELS
      assert.ok(key in IPC_CHANNELS, `main-side code references an unknown IPC_CHANNELS member: ${match[1]}`)
      channels.add(IPC_CHANNELS[key])
    } else {
      // A raw literal on the main side: still pinned by the equality checks
      // below, but the constants are the source of truth — loud here too.
      channels.add(match[2] !== undefined ? match[2] : match[3])
    }
  }
  return [...channels].sort()
}

/** Collect the preload-side channel literals of one ipcRenderer call. */
function collectPreloadChannels(source: string, call: 'invoke' | 'on'): string[] {
  const channels = new Set<string>()
  const pattern = new RegExp(`ipcRenderer\\.${call}\\(\\s*'([^']*)'`, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) channels.add(match[1])
  return [...channels].sort()
}

/** Send-side channels: webContents.send(...) text plus the rendererPush(IPC_CHANNELS.X)
 *  leaf calls (the committed-push helpers live in host-assembly.ts, which is part of
 *  MAIN_SIDE_FILES); the union is what must equal the preload on-set. */
function collectMainSendChannels(source: string): string[] {
  return [...new Set([
    ...collectMainChannels(source, 'webContents.send'),
    ...collectMainChannels(source, 'rendererPush'),
  ])].sort()
}

const mainHandleChannels = collectMainChannels(mainSideSource(), MAIN_HANDLE_CALLS)
const mainSendChannels = collectMainSendChannels(mainSideSource())
const preloadInvokeChannels = collectPreloadChannels(preload, 'invoke')
const preloadOnChannels = collectPreloadChannels(preload, 'on')
/** Swift-only A 桥白名单（当前 Swift-only A 桥白名单政策）：这些 IPC_CHANNELS 键只有
 *  Swift shim 实现、主进程（Electron 侧）按定义零注册——死键检查对它们豁免；
 *  但 preload 不得暴露其通道（只有 shim 实现），且白名单键在 main 侧一旦出现引用
 *  就判红（两侧都注册的通道属于常规通道，不得进白名单）。空表 = 全部 no-op。 */
const swiftOnlyKeys = new Set(swiftOnlyAdditions.map((entry) => entry.key))
const swiftOnlyChannels = new Set(swiftOnlyAdditions.map((entry) => entry.channel))
for (const channel of [...preloadInvokeChannels, ...preloadOnChannels]) {
  assert.equal(swiftOnlyChannels.has(channel), false, `Swift-only 白名单通道不得出现在 preload：${channel}`)
}

test('every main-side ipcMain.handle / deps.ipc.handle channel is an IPC_CHANNELS constant (B8 — no raw main-side literals)', () => {
  const mainSource = mainSideSource()
  const rawLiteral = /(?:ipcMain\.handle|deps\.ipc\.handle)\(\s*'([^']*)'|(?:ipcMain\.handle|deps\.ipc\.handle)\(\s*"([^"]*)"/.exec(mainSource)
  assert.equal(rawLiteral, null, `main-side handle registration must use IPC_CHANNELS constants, found raw literal: ${rawLiteral?.[1] ?? rawLiteral?.[2]}`)
})

test('the main-side handle channel set EQUALS the preload invoke channel set (B8)', () => {
  assert.deepEqual(mainHandleChannels, preloadInvokeChannels, 'ipcMain.handle channels drifted from the preload invoke channels')
})

test('the main-side send channel set EQUALS the preload on channel set (B8 — pushes can never drift)', () => {
  assert.deepEqual(mainSendChannels, preloadOnChannels, 'webContents.send channels drifted from the preload on channels')
})

test('every preload channel literal is a known IPC_CHANNELS value (B8 — constants are the single source)', () => {
  const known = new Set<string>(Object.values(IPC_CHANNELS))
  for (const channel of [...preloadInvokeChannels, ...preloadOnChannels]) {
    assert.ok(known.has(channel), `preload references a channel that is not in IPC_CHANNELS: ${channel}`)
  }
})

test('no IPC_CHANNELS constant is dead or duplicated across the main-side files (B12/E8 — Swift-only 白名单键豁免死键，仍不许双引用)', () => {
  // 每个 channel 常量必须在 MAIN_SIDE_FILES 的代码引用中各恰用一次：
  // 0 次 = 死 channel（注册/发送丢失），>1 次 = 意外双引用（镜像集合
  // 相等看不见）。Swift-only A 桥白名单键按定义只有 Swift shim 实现、主进程零注册，
  // 因此豁免死键一侧；但白名单键在 main 侧一出现引用就红（两侧都注册 = 常规通道，
  // 不得进白名单；生成器同样 loud）。计数只认 IPC_CHANNELS.<KEY> 拼写，注释剥离用
  // 下方单趟状态机（正则助手只适用于短 interface 块，整文件 union 会吞掉真实代码）。
  const code = stripCommentsRobust(mainSideSource())
  const dead: string[] = []
  const duplicated: string[] = []
  for (const key of Object.keys(IPC_CHANNELS) as Array<keyof typeof IPC_CHANNELS>) {
    const occurrences = [...code.matchAll(new RegExp(`\\bIPC_CHANNELS\\.${key}\\b`, 'g'))].length
    if (swiftOnlyKeys.has(key)) {
      if (occurrences > 0) duplicated.push(key)
    } else if (occurrences < 1) {
      dead.push(key)
    } else if (occurrences > 1) {
      duplicated.push(key)
    }
  }
  assert.deepEqual(dead, [], 'every non-Swift-only IPC_CHANNELS constant must be referenced at least once by a main-side file')
  assert.deepEqual(duplicated, [], 'every IPC_CHANNELS constant must be referenced exactly once on the main side (a Swift-only key must not be registered there at all)')
})

// ---------------------------------------------------------------------------
// design 19 §3.7: badge wiring pin — the handler has no direct unit seam, so the load-bearing
// call shapes are pinned as source assertions. The BADGE_COUNT registration
// (deps.ipc.handle) and the intent holder live in shell-core, while the quit-time clear keeps its
// "had an intent" guard and the Windows taskbar-overlay clear leaf stays injected from main.ts.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

test('badge wiring is pinned: handler registration + toggle-gated reconcile + quit clear (design 19 §3.7)', () => {
  const mainSource = mainSideSource()
  // W4：处理器必须是 async——它等宿主的**真实腿回执**（setBadgeAndWait）才返回。
  assert.match(mainSource, /deps\.ipc\.handle\(IPC_CHANNELS\.BADGE_COUNT, async \(payload: unknown\) => \{/, 'BADGE_COUNT handler must stay registered through the shell-core registrar (trustedIpc is applied by the assembly-side wrapper)')
  // 设置切换收敛仅在实际携带 badgeEnabled 键时执行（无关设置变更不重发）。
  assert.match(mainSource, /validated\.patch\.notifications\?\.badgeEnabled !== undefined/, 'reconcile must stay gated on badgeEnabled flips only')
  assert.match(mainSource, /reconcileBadgeCount\(\)/, 'toggle reconcile call must stay wired')
  assert.match(mainSource, /if \(badgeTarget !== null\)/, 'quit-time clear guard must stay')
  assert.match(mainSource, /clearBadgeIntentForQuit\(\(\) => \{\s*applyTaskbarOverlayBadge\(0\);?\s*\}\)/, 'quit-time clear must stay a real Windows overlay-clear call')
  assert.doesNotMatch(mainSource, /app\.setBadgeCount\(0\)/, 'Linux/macOS setBadgeCount quit clear is removed (Electron is Windows-only)')
})
