/**
 * The host-face emitter expands a nested type at each use, even across methods
 * in one Remote. Share constructor code while keeping independent JSON Schema
 * objects, Zod instances and lazy caches. Run only on generated JS before Vite.
 */
import { createRequire } from 'node:module'

// Use the parser already shipped with the renderer's bundler.
const { parseAst } = createRequire(createRequire(import.meta.url).resolve('vite'))('rollup/parseAst')

const ZOD_PREFIX = '__chamberZodFactory'
const JSON_PREFIX = '__chamberJsonFactory'
const MIN_LENGTH = 512

export function factorRemoteSchemas(source) {
  if (source.length < MIN_LENGTH * 2 || source.includes(ZOD_PREFIX) || source.includes(JSON_PREFIX)) return source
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

  const roots = []
  function collect(node, firstChild, prefix) {
    if (node.end - node.start < MIN_LENGTH) return
    // Post-order traversal leaves this expression's direct candidates at the end.
    roots.push({ start: node.start, end: node.end, children: roots.splice(firstChild), prefix })
  }

  const dataProperty = prop => prop.type === 'Property' && prop.kind === 'init' && !prop.computed && !prop.method

  // Only the Zod cache expressions may use the module-level z binding.
  // Metadata has a narrower grammar of literal objects, arrays and scalars.
  function visit(node, json = false) {
    if (!node) return false
    if (node.type === 'Literal') return node.regex === undefined && node.bigint === undefined
    const firstChild = roots.length
    if (node.type === 'ArrayExpression' || node.type === 'ObjectExpression') {
      const valid =
        node.type === 'ArrayExpression'
          ? node.elements.every(element => visit(element, json))
          : node.properties.every(prop => dataProperty(prop) && visit(prop.value, json))
      if (valid && json) collect(node, firstChild, JSON_PREFIX)
      return valid
    }
    if (json) return false
    if (node.type === 'Identifier') return node.name === 'z'
    if (
      node.type !== 'CallExpression' ||
      node.callee.type !== 'MemberExpression' ||
      node.callee.computed ||
      !visit(node.callee.object) ||
      !node.arguments.every(arg => visit(arg))
    )
      return false
    if (node.callee.object.name === 'z') collect(node, firstChild, ZOD_PREFIX)
    return true
  }

  function collectClosed(node, json) {
    const before = roots.length
    if (!visit(node, json)) roots.length = before
  }

  // The emitter writes jsonSchema next to codec factories. Follow only data
  // properties of the exported spec, never callbacks or arbitrary JS objects.
  function visitSpec(node) {
    if (node?.type === 'ArrayExpression') node.elements.forEach(visitSpec)
    if (node?.type !== 'ObjectExpression') return
    for (const prop of node.properties) {
      if (!dataProperty(prop)) continue
      if (prop.key.name === 'jsonSchema') collectClosed(prop.value, true)
      else visitSpec(prop.value)
    }
  }

  for (const statement of body) {
    if (statement.type === 'ExportNamedDeclaration' && statement.declaration?.type === 'VariableDeclaration') {
      for (const { id, init } of statement.declaration.declarations) {
        if (
          id.name === 'TYPERT_REMOTE' &&
          init?.type === 'CallExpression' &&
          init.callee.name === 'createTypertRemoteInfo'
        )
          visitSpec(init.arguments[0])
      }
    }
    if (statement.type !== 'VariableDeclaration') continue
    for (const { init } of statement.declarations) {
      if (
        init?.type === 'ArrowFunctionExpression' &&
        !init.params.length &&
        init.body.type === 'AssignmentExpression' &&
        init.body.operator === '??='
      ) {
        collectClosed(init.body.right, false)
      }
    }
  }

  // Count a shared parent's body only once. Descendants can still be shared
  // within that body, across different parents or with a top-level codec.
  const definitions = new Map()
  const factories = []
  function index(nodes) {
    for (const node of nodes) {
      const text = source.slice(node.start, node.end)
      const first = definitions.get(text)
      if (first === undefined) {
        definitions.set(text, node)
        index(node.children)
        continue
      }
      if (first.name === undefined) {
        first.name = first.prefix + factories.length
        factories.push(first)
      }
      node.name = first.name
    }
  }
  index(roots)
  if (!factories.length) return source

  function render({ start, end, children }) {
    let offset = start
    let result = ''
    for (const child of children) {
      result += source.slice(offset, child.start) + (child.name ? child.name + '()' : render(child))
      offset = child.end
    }
    return result + source.slice(offset, end)
  }
  const declarations = factories.map(node => `function ${node.name}() { return ${render(node)} }\n`)
  return render({ start: 0, end: source.length, children: roots }) + '\n' + declarations.join('')
}
