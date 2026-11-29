/**
 * Browser-side plugin read-face lockstep (design 21 §3 「单一定义」): the retained
 * settings-connections plugin READ face consumes the ONE manifest/refusal definition
 * from the neutral wire package through client-core's browser face — no local
 * re-declaration may exist here (D1：写面退役，读面保留).
 *
 * Reference identity proves the face is a pass-through, not a copy; the source locks
 * pin control-plane.ts to the shared refusal vocabulary.
 *
 * Run directly: node packages/dsh-chamber-client-ui-settings-connections/test/plugin-management/plugin-manifest-lockstep.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  hasXWildcard as faceHasXWildcard,
  isMaterializedValue as faceIsMaterializedValue,
} from '@dsh-chamber/dsh-chamber-client-core/plugin-manifest'
import {
  hasXWildcard as wireHasXWildcard,
  isMaterializedValue as wireIsMaterializedValue,
} from '../../../dsh-chamber-wire/src/plugin-manifest.ts'

test('client-core face is a pass-through: the same function objects as the wire source', () => {
  assert.equal(faceIsMaterializedValue, wireIsMaterializedValue)
  assert.equal(faceHasXWildcard, wireHasXWildcard)
})

test('hasXWildcard parity with the wire definition', () => {
  for (const value of ['x', '1.x', '1.2.x', '^1.x', '~2.x', 'v1.x', '1.2.3', 'latest', 'lexical']) {
    assert.equal(faceHasXWildcard(value), wireHasXWildcard(value), value)
  }
})

test('control-plane.ts consumes the shared manifest/refusal face and declares no local copy', () => {
  const source = readFileSync(fileURLToPath(new URL('../../src/client/control-plane.ts', import.meta.url)), 'utf8')
  assert.match(source, /from '@dsh-chamber\/dsh-chamber-client-core\/plugin-manifest'/,
    'the retained installed projection must import the single source through the browser face')
  assert.doesNotMatch(source, /export (?:type|interface) PluginProfileRefusalCode/,
    'the refusal-code vocabulary has ONE definition — the wire face')
  assert.doesNotMatch(source, /export (?:type|interface) PluginManifestModel/,
    'the manifest model has ONE definition — the wire face')
})
