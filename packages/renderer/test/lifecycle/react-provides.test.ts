/**
 * M05-B′ contract: ONE page-level framework supply row.
 *
 * Upstream alpha.4 provides React/ReactDOM/jsx-runtime/TanStack Virtual from its
 * `immediately` row `@deepseek-ai/dsh-client-ui-react`; the chamber page provides the
 * same ids from its own composite boot row (react-provides.ts) so N-ctx shells share
 * one identity. Three sides must stay lockstep:
 *  - the vendored `ui-react` tsdown `provides` map (the upstream contract),
 *  - dsh-client-web's PROVIDED_PLATFORM_MODULES (the platform oracle),
 *  - the composite's PLATFORM_PROVIDES factories (the page's actual supplier).
 * The factories must return the SAME bundled instances on every call: a second React
 * module graph would split hooks/context identities.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { PROVIDED_PLATFORM_IDS } from '../../src/chamber-covered.ts'
import { PLATFORM_PROVIDES } from '../../src/react-provides.ts'

/** The provided module ids, in declaration order (the boot-row `provides` keys). */
const PROVIDED_MODULE_IDS = Object.keys(PLATFORM_PROVIDES) as Array<keyof typeof PLATFORM_PROVIDES>

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const PROVIDES_SOURCE = stripComments(readFileSync(new URL('../../src/react-provides.ts', import.meta.url), 'utf8'))

/** The provided ids of the vendored `ui-react` tsdown config (upstream contract). */
function vendorProvidesIds(): string[] {
  const config = stripComments(readFileSync(
    join(ROOT, 'vendor/harness-checkout/packages/client/ui-react/tsdown.config.ts'), 'utf8'))
  const block = /provides:\s*\{([\s\S]*?)\n\s*\}/u.exec(config)?.[1]
  assert.ok(block !== undefined, 'the vendored ui-react tsdown config carries a provides map')
  return [...block.matchAll(/'([^']+)':/gu)].map(match => match[1]!).sort()
}

/** The PROVIDED_PLATFORM_MODULES ids of dsh-client-web's platform oracle. */
function platformProvidedIds(): string[] {
  const platform = stripComments(readFileSync(new URL('../../../../packages/dsh-client-web/src/platform.ts', import.meta.url), 'utf8'))
  const block = /export const PROVIDED_PLATFORM_MODULES = \[([\s\S]*?)\] as const/u.exec(platform)?.[1]
  assert.ok(block !== undefined, 'platform.ts declares PROVIDED_PLATFORM_MODULES')
  return [...block.matchAll(/'([^']+)'/gu)].map(match => match[1]!).sort()
}

test('the three supply declarations agree on the provided ids', () => {
  const vendor = vendorProvidesIds()
  assert.deepEqual(vendor, [...PROVIDED_PLATFORM_IDS].sort(),
    'chamber-covered PROVIDED_PLATFORM_IDS drifted from the vendored ui-react provides map')
  assert.deepEqual(platformProvidedIds(), vendor,
    "dsh-client-web's PROVIDED_PLATFORM_MODULES drifted from the vendored ui-react provides map")
  assert.deepEqual([...PROVIDED_MODULE_IDS].sort(), vendor,
    'the composite supply factories drifted from the vendored ui-react provides map')
})

test('the page framework ranges track the vendored ui-react declaration', () => {
  const vendor = JSON.parse(readFileSync(
    join(ROOT, 'vendor/harness-checkout/packages/client/ui-react/package.json'), 'utf8')) as {
      devDependencies?: { react?: string; 'react-dom'?: string; '@tanstack/react-virtual'?: string }
    }
  const renderer = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    dependencies?: { react?: string; 'react-dom'?: string }
    devDependencies?: { '@tanstack/react-virtual'?: string }
  }
  assert.equal(renderer.dependencies?.react, vendor.devDependencies?.react,
    'the page React range drifted from the vendored ui-react declaration')
  assert.equal(renderer.dependencies?.['react-dom'], vendor.devDependencies?.['react-dom'],
    'the page ReactDOM range drifted from the vendored ui-react declaration')
  // The virtual package is a build-time/dev dependency in both trees and is one of
  // the five provided ids; compare the version floor, not the range operator.
  const floor = (range: string | undefined): string | undefined => range?.replace(/^[~^]/u, '')
  assert.equal(floor(renderer.devDependencies?.['@tanstack/react-virtual']),
    floor(vendor.devDependencies?.['@tanstack/react-virtual']),
    'the page TanStack Virtual range drifted from the vendored ui-react declaration')
})

test('every provided id materializes the SAME bundled module instance on every call', () => {
  const ids = Object.keys(PLATFORM_PROVIDES) as Array<keyof typeof PLATFORM_PROVIDES>
  assert.deepEqual([...ids].sort(), [...PROVIDED_MODULE_IDS].sort())
  const first = ids.map(id => (PLATFORM_PROVIDES[id] as () => unknown)())
  const second = ids.map(id => (PLATFORM_PROVIDES[id] as () => unknown)())
  for (const [index, value] of first.entries()) {
    assert.equal(typeof value, 'object', ids[index] + ' must materialize a module namespace')
    assert.equal(second[index], value, ids[index] + ' must keep ONE page-level identity')
  }
  // The React namespace carries the resolved version: the page must not mix graphs even
  // when some host graph resolves another React copy of its own.
  const react = PLATFORM_PROVIDES['react']() as { version?: unknown; createElement?: unknown }
  assert.equal(typeof react.version, 'string', 'react exposes its version')
  assert.match(String(react.version), /^19\./u, 'the page framework identity is React 19 (not the dead 18 declaration)')
  assert.equal(typeof react.createElement, 'function')
})

test('the boot manifest declares the composite app row immediately so it may provide', () => {
  // assertMayProvide (vendor client-modules system.ts) only accepts the page's
  // provides map from a manifest entry whose row is `immediately: true`. If the
  // generator drops or flips that flag, the real boot becomes boot-fatal while the
  // source-declaration tests above stay green — so the generated row is locked here.
  const script = stripComments(readFileSync(new URL('../../scripts/gen-boot-manifest.mjs', import.meta.url), 'utf8'))
  const entries = /const entries = \[\s*\{([^{}]*)\},?\s*\]/u.exec(script)?.[1]
  assert.ok(entries !== undefined, 'gen-boot-manifest writes one literal boot entry row')
  assert.equal((entries.match(/immediately:/gu) ?? []).length, 1,
    'the single composite row must carry exactly one immediately flag')
  assert.match(entries, /immediately:\s*true/u,
    'the app row must be immediate: assertMayProvide only accepts provides from an immediately row')
  assert.match(entries, /id:\s*CHAMBER_ID/u, 'the immediate row is the chamber composite id')
})

test('the supply row is registered exactly once by the composite boot registration', () => {
  const entry = stripComments(readFileSync(new URL('../../src/chamber-entry.ts', import.meta.url), 'utf8'))
  const registrations = [...entry.matchAll(/__ModuleLoader__\.load\(\{[^}]*id: CHAMBER_APP_ID[^}]*\}/gu)]
  assert.equal(registrations.length, 1, 'the composite app row registers once')
  assert.match(registrations[0]![0], /provides: PLATFORM_PROVIDES/u,
    'the app row (the manifest immediate row) carries the page provides map')
  assert.match(PROVIDES_SOURCE, /\breact: \(\) => React/u)
})
