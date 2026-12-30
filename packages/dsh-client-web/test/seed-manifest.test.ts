/**
 * node:test for the alpha.1 static-module manifest protocol (`src/seed.ts`) and the
 * 0.2.3-alpha.4 three-owner platform split (`src/platform.ts`).
 *
 * Why a real-module test: the old table was a specifier → namespace RECORD, while
 * `ClientModuleCreateOptions.staticModules` now takes `readonly DshClientModuleManifest[]`
 * ({ id, factory, meta? }). A type-only change would pass tsc while the module system
 * registers nothing by id, so this suite imports the SHIPPED seed against the boot
 * runtime fixture and pins the protocol shape (ids, factories, stable identities).
 *
 * The seed answers both Cordis names, Zod and the client store.
 * React/ReactDOM/jsx-runtime/TanStack Virtual and the three `immediately` client packages
 * are NOT seeded — they are provided by the composite boot row or answered by composite
 * factories. Seeding any of them is boot-fatal (the seed registers first), which is why
 * these arms pin the exact partition.
 *
 * It also pins the chamber source-state deviation: the vendor tree is consumed as
 * SOURCES by the Vite build, so `compiledModule()` must wrap a namespace with no
 * build-time `__$dsh_client_module_manifest` export instead of throwing.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { getStaticModules } from '../src/seed.ts'
import {
  COMPOSITE_PLATFORM_MODULES, PLATFORM_MODULES, PROVIDED_PLATFORM_MODULES, SEEDED_PLATFORM_MODULES,
} from '../src/platform.ts'

/** The require a module factory receives; the seed's factories bundle their namespace. */
const refusingRequire = (() => { throw new Error('the seed namespace must be fully bundled') }) as never

test('the platform list is a disjoint three-owner partition of the upstream 12 specifiers', () => {
  const union = [...SEEDED_PLATFORM_MODULES, ...PROVIDED_PLATFORM_MODULES, ...COMPOSITE_PLATFORM_MODULES]
  assert.deepEqual([...union].sort(), [...PLATFORM_MODULES].sort(),
    'PLATFORM_MODULES = seed words + provided ids + composite-answered words (no fourth owner)')
  assert.equal(new Set(union).size, union.length, 'the three supply sets are disjoint')
  assert.equal(PLATFORM_MODULES.length, 12, 'the upstream platform list includes both Cordis names')
  assert.deepEqual([...SEEDED_PLATFORM_MODULES], ['@deepseek-ai/cordis', 'cordis', 'zod', '@deepseek-ai/dsh-client-store'],
    'both Cordis specifiers are seeded')
  assert.deepEqual([...PROVIDED_PLATFORM_MODULES], [
    'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@tanstack/react-virtual',
  ], 'the provided ids are the vendored ui-react row\'s provides map')
})

test('the static table is an array of manifests, one per SEEDED platform word, in platform order', () => {
  const modules = getStaticModules()
  assert.ok(Array.isArray(modules), 'alpha.1 staticModules is a manifest ARRAY, not a specifier record')
  assert.deepEqual(modules.map(module => module.id), [...SEEDED_PLATFORM_MODULES],
    'one manifest per SEEDED platform word, in the seed declaration order')
  for (const module of modules) {
    assert.equal(typeof module.id, 'string')
    assert.equal(typeof module.factory, 'function', module.id + ' must carry a JS factory')
  }
})

test('no provided or composite-answered word is seeded (a second registration is boot-fatal)', () => {
  const seeded = new Set(getStaticModules().map(module => module.id))
  for (const id of [...PROVIDED_PLATFORM_MODULES, ...COMPOSITE_PLATFORM_MODULES]) {
    assert.equal(seeded.has(id), false, id + ' must not be seeded: another owner answers it')
  }
})

test('every factory materializes the shell-static namespace without evaluating meta', () => {
  const modules = getStaticModules()
  for (const module of modules) {
    const exports = module.factory(refusingRequire)
    assert.equal(typeof exports, 'object', module.id + ' factory returns the namespace object')
    assert.equal(module.meta, undefined, 'the chamber source build carries no stylesheet meta')
  }
})

test('the namespace identity is the shell-static one (one instance per word, per page)', () => {
  const modules = getStaticModules()
  const first = modules.map(module => module.factory(refusingRequire))
  assert.equal(first[0], first[1], 'published and bare Cordis imports must share the same namespace')
  const second = getStaticModules().map(module => module.factory(refusingRequire))
  for (const [index, value] of first.entries()) {
    assert.equal(second[index], value, modules[index]?.id + ' must reuse the same shared identity')
  }
  // The fixture namespace includes a named export: the factory must return the
  // module's exports object, not a copy that would break require identity.
  assert.equal('Context' in (first[0] as Record<string, unknown>), true)
})

test('compiledModule wraps a source-state library instead of throwing (chamber C3 deviation)', () => {
  // dsh-client-store is the upstream compiledModule() word the seed still carries.
  // The fixture module carries no __$dsh_client_module_manifest, exactly like the
  // pinned vendor source; the local wrapper is the source-state answer.
  const module = getStaticModules().find(candidate => candidate.id === '@deepseek-ai/dsh-client-store')
  assert.ok(module !== undefined, '@deepseek-ai/dsh-client-store must still be seeded')
  assert.equal(typeof module.factory(refusingRequire), 'object')
  assert.equal(module.meta, undefined)
})
