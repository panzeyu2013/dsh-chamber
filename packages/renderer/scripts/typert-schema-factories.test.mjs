import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { factorRemoteSchemas } from './typert-schema-factories.mjs'

const child = `z.object({ text: z.string().readonly().describe('${'payload '.repeat(80)}') })`
const makeRemote = expression => `import { z } from 'zod'
let a, b
const left = () => (a ??= ${expression})
const right = () => (b ??= ${expression})
`

const makeSpec = schema => `import { z } from 'zod'
export const TYPERT_REMOTE = createTypertRemoteInfo({
  methods: {
    create: { parameters: [{ codec: { jsonSchema: ${schema} } }] },
    list: { result: { jsonSchema: { type: 'array', items: ${schema} } } }
  }
}, z)
`

test('repeated JSON Schema subtrees retain descriptions, field order and independent mutable objects', () => {
  const branch = { type: 'object', properties: { task: { type: 'string', description: 'task '.repeat(150) } } }
  const schema = { oneOf: [branch, branch], additionalProperties: false }
  const source = makeSpec(JSON.stringify(schema))
  const factored = factorRemoteSchemas(source)
  assert.ok(factored.length < source.length)
  assert.equal(factored.match(/function __chamberJsonFactory/g)?.length, 2)
  assert.equal(factorRemoteSchemas(factored), factored)
  const run = code => new Function('z', 'createTypertRemoteInfo',
    code.slice(code.indexOf('\n')).replace('export const', 'const') + '\nreturn TYPERT_REMOTE.methods',
  )(z, spec => spec)
  const methods = run(factored)
  assert.equal(JSON.stringify(methods), JSON.stringify(run(source)))
  const input = methods.create.parameters[0].codec.jsonSchema
  const output = methods.list.result.jsonSchema.items
  assert.notEqual(input.oneOf, output.oneOf)
  input.oneOf[0].properties.task.description = 'changed'
  assert.deepEqual(input.oneOf[1], branch)
  assert.deepEqual(output, schema)
})

test('leave dynamic schemas, unrelated exports and non-schema metadata untouched', () => {
  const large = JSON.stringify({ description: 'unchanged '.repeat(90) })
  const source = makeSpec(large)
  for (const unsupported of [
    source.replaceAll('jsonSchema:', 'other:'),
    source.replace('TYPERT_REMOTE', 'OTHER'),
    source.replace('createTypertRemoteInfo', 'otherBuilder'),
    source.replaceAll('jsonSchema:', '[key]:'),
    makeSpec(`{ nested: ${large}, dynamic: getSchema() }`),
    makeSpec(`{ nested: ${large}, ...other }`),
    makeSpec(`{ nested: ${large}, ref: z }`),
    makeSpec(`() => (${large})`),
    source + 'const __chamberJsonFactory0 = 0',
  ]) assert.equal(factorRemoteSchemas(unsupported), unsupported)
})

test('share repeated constructor code without eager creation, coalescing objects or dropping metadata', () => {
  const source = makeRemote(`z.object({ item: ${child}, optional: ${child}.optional() }).readonly()`)
  const factored = factorRemoteSchemas(source)
  assert.ok(factored.length < source.length)
  assert.equal(factored.match(/function __chamberZodFactory/g)?.length, 2, 'shared parent and its repeated child')
  assert.equal(factorRemoteSchemas(factored), factored)
  let calls = 0
  const instrumented = { ...z, object: (...args) => { calls++; return z.object(...args) } }
  const run = (code, library) => new Function('z', code.slice(code.indexOf('\n')) + '\nreturn [left, right]')(library)
  const [left, right] = run(factored, instrumented)
  assert.equal(calls, 0)
  const schema = left()
  assert.equal(calls, 3)
  assert.equal(left(), schema)
  assert.equal(calls, 3, 'keeps the original lazy cache')
  const other = right()
  assert.notEqual(schema, other)
  assert.notEqual(schema.unwrap().shape.item, other.unwrap().shape.item)
  const expected = run(source, z)[0]()
  assert.deepEqual(z.toJSONSchema(schema), z.toJSONSchema(expected))
  const valid = { item: { text: 'hello' } }
  assert.deepEqual(schema.parse(valid), expected.parse(valid))
  assert.ok(Object.isFrozen(schema.parse(valid)))
  assert.deepEqual(schema.safeParse({}).error.issues, expected.safeParse({}).error.issues)
})

test('count child uses in distinct factory bodies rather than in duplicated input text', () => {
  const oneChild = 'z.object({ item: ' + child + ' })'
  const source = makeRemote(oneChild)
  const once = factorRemoteSchemas(source)
  assert.equal(once.match(/function __chamberZodFactory/g)?.length, 1, 'no single-use forwarding factory')
  const nested = source + 'let c\nconst third = () => (c ??= z.array(' + child + '))\n'
  const factored = factorRemoteSchemas(nested)
  assert.equal(factored.match(/function __chamberZodFactory/g)?.length, 2)
  assert.equal(factored.split(child).length, 2, 'the constructor occurs once across both cache shapes')
  const run = new Function('z', factored.slice(factored.indexOf('\n')) + '\nreturn [left, right, third]')
  const [left, right, third] = run(z)
  assert.notEqual(left().shape.item, right().shape.item)
  assert.notEqual(left().shape.item, third().element)
  assert.deepEqual(z.toJSONSchema(left().shape.item), z.toJSONSchema(third().element))
  assert.deepEqual(third().parse([{ text: 'ok' }]), [{ text: 'ok' }])
})

test('only closed literals inside generated, parameterless Zod cache expressions may move', () => {
  const object = `z.object({ text: z.string().describe('${'label'.repeat(130)}') })`
  const source = makeRemote(object)
  assert.notEqual(factorRemoteSchemas(source), source)
  for (const unsupported of [
    source.replace("'zod'", "'other'"),
    source.replaceAll('() =>', '(z) =>'),
    source.replaceAll('??=', '='),
    source.replaceAll('text:', '[computed]:'),
    source.replaceAll('text:', '...shared, text:'),
    source.replaceAll('text:', 'text: local, more:'),
    source.replaceAll('text:', 'text: () =>'),
    makeRemote('z.object({ item: ' + child + ', custom: createInLocalScope() })'),
    source + 'const __chamberZodFactory0 = 0',
    makeRemote('z.string()'),
    makeRemote(JSON.stringify(object)),
  ]) assert.equal(factorRemoteSchemas(unsupported), unsupported)
})
