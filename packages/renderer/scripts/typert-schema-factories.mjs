/**
 * The host-face emitter expands a nested type at each use, even across methods
 * in one Remote. Share the constructor code, never the Zod instances or their
 * per-codec lazy caches. Run only on the generated JavaScript before Vite.
 */
import { createRequire } from 'node:module'

// Use the parser already shipped with the renderer's bundler.
const { parseAst } = createRequire(createRequire(import.meta.url).resolve('vite'))('rollup/parseAst')

const PREFIX = '__chamberZodFactory'
const MIN_LENGTH = 512

export function factorRemoteSchemas(source) {
  if (source.includes(PREFIX) || source.length < MIN_LENGTH * 2) return source
  const { body } = parseAst(source)
  const importsZod = body.some(
    node =>
      node.type === 'ImportDeclaration' &&
      node.source.value === 'zod' &&
      node.specifiers.some(
        spec => spec.type === 'ImportSpecifier' && spec.imported.name === 'z' && spec.local.name === 'z',
      ),
  )
  if (!importsZod) return source

  // Only descend through literal data and method chains on the module-level
  // z binding. A closure, a computed key or a reference to another codec is
  // outside this grammar and cannot be moved out of its original scope.
  const counts = new Map()
  const candidates = []
  function visit(node) {
    if (!node) return false
    if (node.type === 'Literal') return true
    if (node.type === 'Identifier') return node.name === 'z'
    if (node.type === 'ArrayExpression') return node.elements.every(visit)
    if (node.type === 'ObjectExpression')
      return node.properties.every(
        prop => prop.type === 'Property' && prop.kind === 'init' && !prop.computed && !prop.method && visit(prop.value),
      )
    if (
      node.type !== 'CallExpression' ||
      node.callee.type !== 'MemberExpression' ||
      node.callee.computed ||
      !visit(node.callee.object) ||
      !node.arguments.every(visit)
    )
      return false
    if (node.callee.object.name === 'z' && node.end - node.start >= MIN_LENGTH) {
      const text = source.slice(node.start, node.end)
      counts.set(text, (counts.get(text) ?? 0) + 1)
      candidates.push({ start: node.start, end: node.end, text })
    }
    return true
  }

  for (const statement of body) {
    if (statement.type !== 'VariableDeclaration') continue
    for (const { init } of statement.declarations) {
      if (
        init?.type === 'ArrowFunctionExpression' &&
        !init.params.length &&
        init.body.type === 'AssignmentExpression' &&
        init.body.operator === '??='
      )
        visit(init.body.right)
    }
  }

  // Select outermost repeats; a child already covered by a parent must not
  // be emitted again or count towards the savings at a different call site.
  const selected = new Map()
  let coveredUntil = 0
  for (const item of candidates.sort((a, b) => a.start - b.start)) {
    if (item.start < coveredUntil || counts.get(item.text) < 2) continue
    if (!selected.has(item.text)) selected.set(item.text, [])
    selected.get(item.text).push(item)
    coveredUntil = item.end
  }
  const edits = []
  const factories = []
  for (const [text, matches] of selected) {
    if (matches.length < 2) continue
    const name = PREFIX + factories.length
    factories.push(`function ${name}() { return ${text} }\n`)
    for (const { start, end } of matches) edits.push({ start, end, name })
  }
  let offset = 0
  let output = ''
  for (const { start, end, name } of edits.sort((a, b) => a.start - b.start)) {
    output += source.slice(offset, start) + name + '()'
    offset = end
  }
  if (!factories.length) return source
  return output + source.slice(offset) + '\n' + factories.join('')
}
