#!/usr/bin/env node
/**
 * Lightweight Windows signing preflight for the GitHub-hosted build-windows leg.
 *
 * Upstream runs a hardware signing probe (windows-signing-preflight.ts); chamber
 * has no SafeNet token/EV resource and uses WIN_CSC_LINK/WIN_CSC_KEY_PASSWORD
 * with electron-builder Authenticode. This preflight validates the configured
 * secret shape/thumbprint before a Windows build touches signing, without
 * importing external tools or printing secret values. Real Authenticode
 * verification remains in verify-windows-pack --verify-signer (Windows-only).
 */
import { existsSync, statSync } from 'node:fs'
import { argv, env, exit } from 'node:process'
import { isCliEntry } from '../../../scripts/lib/cli.mjs'

export function normalizeThumbprint(value) {
  if (value === undefined || value === null) return ''
  return String(value)
    .replace(/[^0-9a-f]/giu, '')
    .toUpperCase()
}

function base64PayloadLength(value) {
  try {
    return Buffer.from(value.replace(/\s+/gu, ''), 'base64').length
  } catch {
    return 0
  }
}

/**
 * Pure preflight: never reads or logs secret contents.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, requireSigned?: boolean, dryRun?: boolean, exists?: typeof existsSync, size?: (path: string) => number }} options
 * @returns {{ action: 'run' | 'skip' | 'fail', problems: string[], plan: object | null }}
 */
export function planWindowsSigningPreflight({
  env: environment = env,
  platform = process.platform,
  requireSigned = false,
  dryRun = false,
  exists = existsSync,
  size = path => statSync(path).size,
} = {}) {
  if (dryRun) return { action: 'skip', problems: [], plan: { reason: 'dry-run skips Windows signing preflight' } }
  if (platform !== 'win32')
    return { action: 'skip', problems: [], plan: { reason: 'Windows signing preflight is Windows-only' } }
  const problems = []
  const link = (environment.WIN_CSC_LINK ?? '').trim()
  const password = environment.WIN_CSC_KEY_PASSWORD ?? ''
  const publisherName = (environment.WIN_CSC_PUBLISHER_NAME ?? '').trim()
  const thumbprint = normalizeThumbprint(
    environment.WIN_CSC_THUMBPRINT ?? environment.DSH_CHAMBER_EXPECTED_SIGNER_THUMBPRINT ?? '',
  )
  if (link === '') {
    if (requireSigned) problems.push('WIN_CSC_LINK is required for a signed Windows release')
    else return { action: 'skip', problems: [], plan: { reason: 'unsigned build (WIN_CSC_LINK not configured)' } }
  }
  if (password === '') problems.push('WIN_CSC_KEY_PASSWORD is required for a signed Windows release')
  let linkKind = 'base64'
  if (link !== '') {
    const pathLike =
      link.includes('\\') ||
      /^[A-Za-z]:[\\/]/u.test(link) ||
      link.startsWith('./') ||
      link.startsWith('../') ||
      link.startsWith('/') ||
      /\.(?:p12|pfx|cer|crt)$/iu.test(link) ||
      link.startsWith('file://')
    if (exists(link)) {
      linkKind = 'file'
      try {
        if (size(link) === 0) problems.push('WIN_CSC_LINK certificate file is empty')
      } catch {
        problems.push('WIN_CSC_LINK certificate file is unreadable')
      }
    } else if (pathLike) {
      problems.push('WIN_CSC_LINK points at a missing certificate file')
    } else if (base64PayloadLength(link) === 0) {
      problems.push('WIN_CSC_LINK is neither an existing certificate path nor non-empty base64 data')
    }
  }
  if (publisherName !== '' && /[\r\n]/u.test(publisherName))
    problems.push('WIN_CSC_PUBLISHER_NAME must be a single-line value')
  const rawThumbprint = environment.WIN_CSC_THUMBPRINT ?? environment.DSH_CHAMBER_EXPECTED_SIGNER_THUMBPRINT ?? ''
  if (String(rawThumbprint).trim() !== '' && !/^[0-9A-F]{40}$/u.test(thumbprint)) {
    problems.push('WIN_CSC_THUMBPRINT must be a 40-hex SHA-1 certificate thumbprint')
  }
  if (problems.length > 0) return { action: 'fail', problems, plan: null }
  return {
    action: 'run',
    problems: [],
    plan: {
      linkKind,
      hasPassword: password !== '',
      publisherName: publisherName === '' ? null : publisherName,
      thumbprint: thumbprint === '' ? null : thumbprint,
    },
  }
}

function main() {
  const args = argv.slice(2)
  let requireSigned = env.DSH_CHAMBER_REQUIRE_SIGNED === '1'
  let dryRun = env.DSH_CHAMBER_DRY_RUN === '1'
  for (const arg of args) {
    if (arg === '--require-signed') requireSigned = true
    else if (arg === '--dry-run') dryRun = true
    else {
      console.error('usage: windows-signing-preflight.mjs [--require-signed] [--dry-run]')
      return 2
    }
  }
  const verdict = planWindowsSigningPreflight({ env, requireSigned, dryRun })
  for (const problem of verdict.problems) console.error('windows-signing-preflight: ' + problem)
  if (verdict.action === 'fail') return 1
  if (verdict.action === 'skip') {
    console.log('windows-signing-preflight: SKIP — ' + (verdict.plan?.reason ?? 'not required'))
    return 0
  }
  console.log('windows-signing-preflight: OK — ' + JSON.stringify(verdict.plan))
  return 0
}

if (isCliEntry(import.meta.url, argv[1])) process.exitCode = main()
