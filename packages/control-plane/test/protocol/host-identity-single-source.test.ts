/**
 * Host-identity single-source lock: the wire leaf owns the identity method names/order/
 * generations, the activation gate keys the identity row by ROLE, and no consumer source
 * hardcodes an identity method literal. Live code is scanned after stripping comments, so
 * documentation may name the methods while a copy-pasted constant cannot pass.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HOST_IDENTITY_ARMS,
  HOST_IDENTITY_COMPATIBLE_ARMS,
  HOST_IDENTITY_FIXED_ARMS,
  HOST_IDENTITY_METHODS,
  HOST_IDENTITY_PROBE_ROLE,
  LEGACY_HOST_IDENTITY_METHOD,
  LEGACY_HOST_PROBE_METHOD,
  hostIdentityArm,
  isCompatibleHostIdentityArm,
} from '@dsh-chamber/dsh-chamber-wire/host-identity'
import { REQUIRED_ACTIVATION_PROBES } from '../../../dsh-runtime/src/activation-gate.ts'
import { answerIdentity } from '../support/host-identity-generation.ts'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

/** Remove line/block comments outside string literals so docs may name methods. */
function stripComments(source: string): string {
  let out = ''
  let quote: '"' | "'" | '`' | null = null
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (quote !== null) {
      out += char
      if (char === '\\') { out += next ?? ''; index += 2; continue }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; out += char; index += 1; continue }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    out += char
    index += 1
  }
  return out
}

function sourceFiles(root: string, predicate: (rel: string) => boolean): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue
      const rel = relative(REPO_ROOT, full)
      if (predicate(rel)) files.push(full)
    }
  }
  walk(root)
  return files
}

const IDENTITY_METHOD_RE = /desktopFiles\/canOpen|session\/canOpenWorkspacePath/g

test('the wire leaf owns the ordered identity chain and its generations', () => {
  assert.deepEqual(HOST_IDENTITY_ARMS.map(arm => arm.role), ['current', 'previous', 'legacy'])
  assert.deepEqual(HOST_IDENTITY_FIXED_ARMS.map(arm => arm.role), ['current', 'previous'])
  assert.deepEqual([...HOST_IDENTITY_METHODS], HOST_IDENTITY_FIXED_ARMS.map(arm => arm.method))
  assert.equal(hostIdentityArm('current').generation, 'desktopFiles')
  assert.equal(hostIdentityArm('previous').generation, 'sessionController')
  assert.equal(hostIdentityArm('legacy').generation, 'sessionList')
  assert.equal(hostIdentityArm('current').fixedSize, true)
  assert.equal(hostIdentityArm('legacy').fixedSize, false)
  assert.equal(LEGACY_HOST_IDENTITY_METHOD, hostIdentityArm('previous').method)
  assert.equal(LEGACY_HOST_PROBE_METHOD, hostIdentityArm('legacy').method)
})

test('the readiness compatibility floor is current-only (previous/legacy are diagnostic arms)', () => {
  assert.deepEqual([...HOST_IDENTITY_COMPATIBLE_ARMS], ['current'])
  assert.equal(isCompatibleHostIdentityArm('current'), true)
  assert.equal(isCompatibleHostIdentityArm('previous'), false)
  assert.equal(isCompatibleHostIdentityArm('legacy'), false)
})

test('the activation gate requires the hostIdentity ROLE, never a concrete identity method', () => {
  const required = REQUIRED_ACTIVATION_PROBES as readonly string[]
  assert.equal(required.includes(HOST_IDENTITY_PROBE_ROLE), true)
  for (const arm of HOST_IDENTITY_ARMS) {
    assert.equal(required.includes(arm.method), false, `REQUIRED_ACTIVATION_PROBES must not pin ${arm.method}`)
  }
})

test('answerIdentity projects each generation onto its leaf arm (one test-side answer source)', () => {
  for (const generation of ['current', 'previous', 'legacy'] as const) {
    const answer = answerIdentity({ body: { rpcId: 'rpc', method: '' } }, generation)
    assert.equal(answer.method, hostIdentityArm(generation).method)
    assert.equal(answer.response.status, 200)
  }
})

test('no consumer source hardcodes an identity method literal (leaf is the only source)', () => {
  const leaf = join(REPO_ROOT, 'packages', 'dsh-chamber-wire', 'src', 'host-identity.ts')
  assert.equal(statSync(leaf).isFile(), true)
  const leafSource = readFileSync(leaf, 'utf8')
  assert.equal(/from\s+['"](?:node:|electron)/u.test(leafSource), false,
    'the host-identity leaf must stay carrier-free (no node/electron import)')
  const files = [
    ...sourceFiles(join(REPO_ROOT, 'packages', 'control-plane', 'src'), () => true),
    ...sourceFiles(join(REPO_ROOT, 'packages', 'dsh-runtime', 'src'), () => true),
    ...sourceFiles(join(REPO_ROOT, 'packages', 'gateway', 'src', 'runtime'), () => true),
    ...['ssh-identity-probe.ts', 'ssh-provider.ts', 'control-plane-module.ts', 'transport-provider.ts']
      .map(name => join(REPO_ROOT, 'packages', 'desktop', name)),
  ]
  const offenders: string[] = []
  for (const file of files) {
    const source = stripComments(readFileSync(file, 'utf8'))
    IDENTITY_METHOD_RE.lastIndex = 0
    if (IDENTITY_METHOD_RE.test(source)) offenders.push(relative(REPO_ROOT, file))
  }
  assert.deepEqual(offenders, [], 'consumer source must consume the host-identity leaf instead of copying method names')
})
