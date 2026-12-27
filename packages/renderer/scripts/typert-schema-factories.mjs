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
  const roots = []
  function visit(node) {
    if (!node) return false
    if (node.type === 'Literal') return true
    if (node.type === 'Identifier') return node.name === 'z'
    if (node.type === 'ArrayExpression') return node.elements.every(visit)
    if (node.type === 'ObjectExpression')
      return node.properties.every(
        prop => prop.type === 'Property' && prop.kind === 'init' && !prop.computed && !prop.method && visit(prop.value),
      )
    const firstChild = roots.length
    if (
      node.type !== 'CallExpression' ||
      node.callee.type !== 'MemberExpression' ||
      node.callee.computed ||
      !visit(node.callee.object) ||
      !node.arguments.every(visit)
    )
      return false
    if (node.callee.object.name === 'z' && node.end - node.start >= MIN_LENGTH) {
      // Post-order traversal leaves this call's direct candidates at the end.
      roots.push({ start: node.start, end: node.end, children: roots.splice(firstChild) })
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
      ) {
        const before = roots.length
        if (!visit(init.body.right)) roots.length = before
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
        first.name = PREFIX + factories.length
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
