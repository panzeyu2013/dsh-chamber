#!/usr/bin/env node
/**
 * Windows update feed + draft release asset verifier (G08/F27/F28).
 *
 * WHY: electron-builder writes latest.yml (stable) or beta.yml (beta) during
 * `--publish=always` and uploads it next to the NSIS installer into the draft
 * GitHub Release. Existence of the yml proves nothing: its version, file URL,
 * sha512 and (when present) size must match the candidate installer, and the
 * draft release must actually contain bytes matching the local artifacts before
 * finalize flips the draft public. This module is the release-time gate.
 *
 * Format note: electron-builder 26 with differentialPackage=false (design 11)
 * emits { version, files:[{url, sha512}], path, sha512, releaseDate } and OMITS
 * the size fields. Size is therefore validated whenever the feed carries it,
 * and the draft readback always compares the GitHub asset size plus a content
 * hash (API digest when present, otherwise the downloaded bytes) against the
 * local installer/feed. No blockmap is expected or accepted (design 11).
 *
 * CLI:
 *   node scripts/release/preflight/verify-windows-feed.mjs \
 *     --release-dir <dir> --version <X.Y.Z[-beta.N]> \
 *     [--draft-release-id <release-id>] [--repository <owner/repo>] \
 *     [--api-url <https://api.github.com>]
 *
 * Draft mode needs GH_TOKEN or GITHUB_TOKEN (GITHUB_REPOSITORY is the default
 * repository). Local-only mode needs no credential and is what the Windows
 * verify step runs for every formal build; the follow-up draft readback step
 * passes --draft-release-id from create-release. This includes unsigned
 * stable and beta releases. Dry runs skip this gate because --publish=never writes no feed.
 */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isCliEntry } from '../../lib/cli.mjs'
import { releaseChannel } from './release-semver.mjs'

/** Stable and beta Windows electron-updater feed names. */
export const WINDOWS_LATEST_FEED = 'latest.yml'
export const WINDOWS_BETA_FEED = 'beta.yml'

/** The installer electron-builder writes for a release version (x64 NSIS). */
export function expectedWindowsInstallerName(version) {
  return `dsh-chamber-electron-${version}-x64.exe`
}

/** The channel feed name derived from the canonical release version. */
export function windowsFeedFileName(version) {
  return releaseChannel(version) === 'beta' ? WINDOWS_BETA_FEED : WINDOWS_LATEST_FEED
}

/** Hash one file in streaming chunks (large Windows installers are not buffered). */
export async function hashFile(path, algorithm, encoding) {
  return await new Promise((resolve, reject) => {
    const hash = createHash(algorithm)
    const stream = createReadStream(path)
    stream.on('data', chunk => {
      hash.update(chunk)
    })
    stream.on('error', reject)
    stream.on('end', () => {
      resolve(hash.digest(encoding))
    })
  })
}

function parseScalar(raw, context) {
  const value = raw.trim()
  if (value === '') throw new Error(`${context}: empty scalar`)
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) throw new Error(`${context}: unterminated single-quoted scalar`)
    return value.slice(1, -1).replace(/''/gu, "'")
  }
  if (value.startsWith('"')) {
    if (value.length < 2 || !value.endsWith('"')) throw new Error(`${context}: unterminated double-quoted scalar`)
    try {
      return JSON.parse(value)
    } catch {
      throw new Error(`${context}: invalid double-quoted scalar`)
    }
  }
  return value
}

function parseSize(raw, context) {
  const value = parseScalar(raw, context)
  if (!/^[0-9]+$/u.test(value)) throw new Error(`${context}: size must be a non-negative integer`)
  const size = Number(value)
  if (!Number.isSafeInteger(size)) throw new Error(`${context}: size is outside the safe integer range`)
  return size
}

function setOnce(target, key, value, context) {
  if (target[key] !== undefined) throw new Error(`${context}: duplicate ${key}`)
  target[key] = value
}

/**
 * Parse the restricted electron-updater YAML shape electron-builder emits.
 * Only top-level scalars and the `files:` block list are interpreted; unknown
 * scalar/block fields (releaseDate, releaseNotes, ...) are ignored. Anything
 * that does not fit the supported shape fails loudly rather than guessing.
 * @param {string} text
 * @returns {{version: string, path: string, sha512: string, size?: number, files: Array<{url: string, sha512: string, size?: number}>}}
 */
export function parseWindowsFeed(text) {
  if (typeof text !== 'string') throw new Error('Windows feed content is not text')
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  /** @type {Record<string, unknown>} */
  const top = {}
  /** @type {Array<Record<string, unknown>>} */
  const files = []
  let index = 0
  while (index < lines.length) {
    const raw = lines[index]
    const lineNumber = index + 1
    if (raw.trim() === '' || raw.trim().startsWith('#')) {
      index += 1
      continue
    }
    if (/^[ \t]/u.test(raw)) {
      index += 1
      continue
    } // body of an ignored top-level block
    if (raw.includes('\t')) throw new Error(`Windows feed line ${lineNumber}: tab indentation is not supported`)
    const topMatch = /^([A-Za-z0-9_-]+):(?:[ ]*(.*))?$/u.exec(raw)
    if (topMatch === null) throw new Error(`Windows feed line ${lineNumber}: unsupported YAML syntax`)
    const key = topMatch[1]
    const inline = (topMatch[2] ?? '').trim()
    if (key === 'files') {
      if (inline !== '') throw new Error(`Windows feed line ${lineNumber}: files must be a block list`)
      index += 1
      /** @type {Record<string, unknown> | null} */
      let item = null
      let itemIndent = -1
      while (index < lines.length) {
        const rawItem = lines[index]
        const itemLineNumber = index + 1
        if (rawItem.trim() === '' || rawItem.trim().startsWith('#')) {
          index += 1
          continue
        }
        if (rawItem.includes('\t'))
          throw new Error(`Windows feed line ${itemLineNumber}: tab indentation is not supported`)
        const dash = /^([ ]*)-[ ]*(.*)$/u.exec(rawItem)
        if (dash !== null) {
          if (item !== null) files.push(item)
          itemIndent = dash[1].length
          item = {}
          const rest = dash[2]
          index += 1
          if (rest !== '') {
            const firstField = /^([A-Za-z0-9_-]+):(?:[ ]*(.*))?$/u.exec(rest)
            if (firstField === null)
              throw new Error(`Windows feed line ${itemLineNumber}: unsupported list item syntax`)
            assignFileField(item, firstField[1], firstField[2] ?? '', itemLineNumber)
          }
          continue
        }
        if (item === null) throw new Error(`Windows feed line ${itemLineNumber}: expected a list item under files`)
        const indentation = /^([ ]*)/u.exec(rawItem)[1].length
        if (indentation === 0 && /^[A-Za-z0-9_-]+:/u.test(rawItem)) break // next top-level key
        if (indentation <= itemIndent)
          throw new Error(`Windows feed line ${itemLineNumber}: unexpected indentation in files list`)
        const fieldMatch = /^ +([A-Za-z0-9_-]+):(?:[ ]*(.*))?$/u.exec(rawItem)
        if (fieldMatch === null) throw new Error(`Windows feed line ${itemLineNumber}: unsupported field under files`)
        assignFileField(item, fieldMatch[1], fieldMatch[2] ?? '', itemLineNumber)
        index += 1
      }
      if (item !== null) files.push(item)
      continue
    }
    index += 1
    if (inline === '') {
      // Ignored block field (e.g. releaseNotes): its indented body is skipped by the outer loop.
      continue
    }
    const context = `Windows feed line ${lineNumber} field ${key}`
    if (key === 'version') setOnce(top, 'version', parseScalar(inline, context), context)
    else if (key === 'path') setOnce(top, 'path', parseScalar(inline, context), context)
    else if (key === 'sha512') setOnce(top, 'sha512', parseScalar(inline, context), context)
    else if (key === 'size') setOnce(top, 'size', parseSize(inline, context), context)
  }
  if (top.version === undefined) throw new Error('Windows feed is missing version')
  if (top.path === undefined) throw new Error('Windows feed is missing path')
  if (top.sha512 === undefined) throw new Error('Windows feed is missing sha512')
  if (files.length === 0) throw new Error('Windows feed files list is missing or empty')
  for (const [fileIndex, file] of files.entries()) {
    if (typeof file.url !== 'string' || file.url === '')
      throw new Error(`Windows feed files[${fileIndex}] is missing url`)
    if (typeof file.sha512 !== 'string' || file.sha512 === '')
      throw new Error(`Windows feed files[${fileIndex}] is missing sha512`)
  }
  return {
    version: top.version,
    path: top.path,
    sha512: top.sha512,
    ...(top.size === undefined ? {} : { size: top.size }),
    files: files.map(file => ({
      url: file.url,
      sha512: file.sha512,
      ...(file.size === undefined ? {} : { size: file.size }),
    })),
  }
}

function assignFileField(item, key, rawValue, lineNumber) {
  const context = `Windows feed line ${lineNumber} field files[].${key}`
  if (key === 'size') setOnce(item, 'size', parseSize(rawValue, context), context)
  else if (key === 'url' || key === 'sha512') setOnce(item, key, parseScalar(rawValue, context), context)
  // Unknown file fields (e.g. blockMapSize) are ignored by design; the verifier's
  // single-installer/no-blockmap requirement below still fails closed on extras.
}

/**
 * Verify the local Windows update feed against the candidate installer.
 * @param {{releaseDir: string, version: string, installerName?: string}} options
 */
export async function verifyWindowsFeedLocal({
  releaseDir,
  version,
  installerName = expectedWindowsInstallerName(version),
}) {
  const channel = releaseChannel(version) // validates the canonical release version
  const feedName = windowsFeedFileName(version)
  const otherFeedName = channel === 'beta' ? WINDOWS_LATEST_FEED : WINDOWS_BETA_FEED
  if (typeof releaseDir !== 'string' || releaseDir === '') throw new Error('release directory is required')
  if (!existsSync(releaseDir) || !statSync(releaseDir).isDirectory())
    throw new Error(`release directory not found: ${releaseDir}`)
  const feedPath = join(releaseDir, feedName)
  if (!existsSync(feedPath) || !statSync(feedPath).isFile())
    throw new Error(`missing Windows ${channel} update feed: ${feedName}`)
  if (existsSync(join(releaseDir, otherFeedName))) {
    throw new Error(
      `unexpected ${otherFeedName} beside ${feedName}: ${channel} and opposite-channel feeds must not coexist`,
    )
  }
  const blockmaps = readdirSync(releaseDir).filter(name => name.endsWith('.blockmap'))
  if (blockmaps.length > 0)
    throw new Error(`unexpected Windows blockmap sidecar(s) — design 11 ships none: ${blockmaps.join(', ')}`)
  const installerPath = join(releaseDir, installerName)
  if (!existsSync(installerPath) || !statSync(installerPath).isFile())
    throw new Error(`missing Windows installer: ${installerName}`)
  let feed
  try {
    feed = parseWindowsFeed(readFileSync(feedPath, 'utf8'))
  } catch (error) {
    throw new Error(`${feedName}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const installerSize = statSync(installerPath).size
  const actualSha512 = await hashFile(installerPath, 'sha512', 'base64')
  const problems = []
  if (feed.version !== version)
    problems.push(`version ${JSON.stringify(feed.version)} != expected ${JSON.stringify(version)}`)
  if (feed.path !== installerName)
    problems.push(`path ${JSON.stringify(feed.path)} != ${JSON.stringify(installerName)}`)
  if (feed.files.length !== 1)
    problems.push(`files must contain exactly one installer entry (no blockmap), got ${feed.files.length}`)
  const file = feed.files[0]
  if (file !== undefined) {
    if (file.url !== installerName)
      problems.push(`files[0].url ${JSON.stringify(file.url)} != ${JSON.stringify(installerName)}`)
    if (file.sha512 !== feed.sha512) problems.push('top-level sha512 does not match files[0].sha512')
    if (file.sha512 !== actualSha512) problems.push('files[0].sha512 does not match the installer sha512')
    if (file.size !== undefined && file.size !== installerSize)
      problems.push(`files[0].size ${file.size} != installer size ${installerSize}`)
  }
  if (feed.sha512 !== actualSha512) problems.push('top-level sha512 does not match the installer sha512')
  if (feed.size !== undefined && feed.size !== installerSize)
    problems.push(`size ${feed.size} != installer size ${installerSize}`)
  if (file?.size !== undefined && feed.size !== undefined && file.size !== feed.size)
    problems.push('top-level size does not match files[0].size')
  if (problems.length > 0) throw new Error(`${feedName}: ${problems.join('; ')}`)
  return {
    channel,
    feedName,
    feedPath,
    feedSize: statSync(feedPath).size,
    installerName,
    installerPath,
    installerSize,
    installerSha512: actualSha512,
    feed,
  }
}

function githubHeaders(token, accept) {
  return {
    authorization: `Bearer ${token}`,
    accept,
    'x-github-api-version': '2022-11-28',
    'user-agent': 'dsh-chamber-release-verifier',
  }
}

function parseSha256Digest(value) {
  if (typeof value !== 'string') return null
  const match = /^sha256:([0-9a-f]{64})$/iu.exec(value.trim())
  return match === null ? null : match[1].toLowerCase()
}

async function responseTextSnippet(response) {
  try {
    if (typeof response.text !== 'function') return ''
    const text = await response.text()
    return typeof text === 'string' ? text.replace(/\s+/gu, ' ').slice(0, 200) : ''
  } catch {
    return ''
  }
}

async function hashResponseBody(response, algorithm, encoding) {
  const hash = createHash(algorithm)
  let bytes = 0
  const update = chunk => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    hash.update(buffer)
    bytes += buffer.length
  }
  const body = response?.body
  if (body !== null && body !== undefined && typeof body.getReader === 'function') {
    const reader = body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      update(value)
    }
  } else if (body !== null && body !== undefined && typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) update(chunk)
  } else if (typeof response?.arrayBuffer === 'function') {
    update(await response.arrayBuffer())
  } else {
    throw new Error('downloaded asset response has no readable body')
  }
  return { digest: hash.digest(encoding), bytes }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/** Validate the GitHub API base: HTTPS only, except an explicit loopback test exception. */
function resolveApiBase(apiBase, allowLoopbackHttp) {
  let url
  try {
    url = new URL(String(apiBase))
  } catch {
    throw new Error('invalid GitHub API base URL: ' + JSON.stringify(apiBase))
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('GitHub API base URL must not carry credentials')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('GitHub API base URL must not carry a query or fragment')
  }
  const https = url.protocol === 'https:'
  const loopbackHttp = allowLoopbackHttp === true && url.protocol === 'http:' && isLoopbackHostname(url.hostname)
  if (!https && !loopbackHttp) {
    throw new Error(
      'GitHub API base URL must be HTTPS' +
        (url.protocol === 'http:' ? ' (plain HTTP is allowed only for an explicit loopback test exception)' : ''),
    )
  }
  let api = url.href
  while (api.endsWith('/')) api = api.slice(0, -1)
  return { api, origin: url.origin }
}

/** Parse one absolute/relative URL and enforce HTTPS (with optional explicit loopback HTTP). */
function allowedUrl(value, base, api, allowLoopbackHttp, label) {
  if (value === undefined || value === null || value === '') throw new Error(label + ': URL is missing')
  let url
  try {
    url = new URL(String(value), base)
  } catch {
    throw new Error(label + ': invalid URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(label + ': URL must not carry credentials')
  }
  const https = url.protocol === 'https:'
  const loopbackHttp = allowLoopbackHttp === true && url.protocol === 'http:' && isLoopbackHostname(url.hostname)
  if (!https && !loopbackHttp) throw new Error(label + ': non-HTTPS URL refused: ' + url.origin)
  return url
}

/** API-supplied URLs (Link next, asset.url) must stay on the configured API origin. */
function resolveSameOriginUrl(value, base, api, allowLoopbackHttp, label) {
  const url = allowedUrl(value, base, api, allowLoopbackHttp, label)
  if (url.origin !== api.origin) {
    throw new Error(label + ': URL ' + url.origin + ' is cross-origin to GitHub API ' + api.origin)
  }
  return url
}

/** Redirects must be HTTPS; cross-origin redirects are separate from API JSON calls. */
function resolveRedirectTarget(location, base, api, allowLoopbackHttp, label) {
  const url = allowedUrl(location, base, api, allowLoopbackHttp, label)
  if (url.origin !== api.origin && url.protocol !== 'https:') {
    throw new Error(label + ': cross-origin redirect must be HTTPS')
  }
  return url
}

function positiveTimeout(value, fallback, label) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(label + ' must be a positive integer millisecond timeout')
  return value
}

/** Fetch with an AbortSignal timeout even when a fake/broken fetch ignores the signal. */
async function fetchWithTimeout(fetchImpl, url, init, timeoutMs, label) {
  const controller = new AbortController()
  let timedOut = false
  let abortListener
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    return await Promise.race([
      Promise.resolve().then(() => fetchImpl(url, { ...init, signal: controller.signal })),
      new Promise((_, reject) => {
        abortListener = () => {
          reject(new Error(label + ' timed out after ' + timeoutMs + 'ms'))
        }
        controller.signal.addEventListener('abort', abortListener, { once: true })
      }),
    ])
  } catch (error) {
    if (timedOut) throw new Error(label + ' timed out after ' + timeoutMs + 'ms')
    if (error instanceof Error && error.name === 'AbortError') throw new Error(label + ' was aborted')
    throw error
  } finally {
    clearTimeout(timer)
    if (abortListener !== undefined) controller.signal.removeEventListener('abort', abortListener)
  }
}

/** GitHub API JSON request: Authorization only follows same-origin HTTPS redirects. */
async function fetchApiJsonWithRedirects({ fetchImpl, url, token, api, allowLoopbackHttp, timeoutMs, label }) {
  let current = url
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchWithTimeout(
      fetchImpl,
      current,
      { method: 'GET', headers: githubHeaders(token, 'application/vnd.github+json'), redirect: 'manual' },
      timeoutMs,
      label,
    )
    if (response === null || response === undefined || typeof response.ok !== 'boolean') {
      throw new Error(label + ': did not return an HTTP response')
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response
    if (redirects >= MAX_REDIRECTS) throw new Error(label + ': too many redirects')
    const location = typeof response.headers?.get === 'function' ? response.headers.get('location') : null
    if (typeof location !== 'string' || location === '') throw new Error(label + ': redirect is missing Location')
    const target = resolveRedirectTarget(location, current, api, allowLoopbackHttp, label)
    if (target.origin !== api.origin) {
      throw new Error(label + ': cross-origin redirect refused (' + target.origin + ')')
    }
    current = target.href
  }
}

/** Asset download: Authorization is sent to the API origin only, never across a redirect. */
async function downloadAssetWithRedirects({ fetchImpl, initialUrl, token, api, allowLoopbackHttp, timeoutMs, label }) {
  let current = initialUrl
  for (let redirects = 0; ; redirects += 1) {
    const sameOrigin = current.origin === api.origin
    const headers = sameOrigin
      ? githubHeaders(token, 'application/octet-stream')
      : { accept: 'application/octet-stream', 'user-agent': 'dsh-chamber-release-verifier' }
    const response = await fetchWithTimeout(
      fetchImpl,
      current.href,
      { method: 'GET', headers, redirect: 'manual' },
      timeoutMs,
      label,
    )
    if (response === null || response === undefined || typeof response.ok !== 'boolean') {
      throw new Error(label + ': did not return an HTTP response')
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response
    if (redirects >= MAX_REDIRECTS) throw new Error(label + ': too many redirects')
    const location = typeof response.headers?.get === 'function' ? response.headers.get('location') : null
    if (typeof location !== 'string' || location === '') throw new Error(label + ': redirect is missing Location')
    current = resolveRedirectTarget(location, current.href, api, allowLoopbackHttp, label)
  }
}

function nextLink(linkHeader, currentUrl, api, allowLoopbackHttp, label) {
  if (typeof linkHeader !== 'string' || linkHeader === '') return null
  const match = /<([^>]+)>;\s*rel="next"/u.exec(linkHeader)
  if (match === null) return null
  return resolveSameOriginUrl(match[1], currentUrl, api, allowLoopbackHttp, label + ' Link next').href
}

/**
 * Read back the draft GitHub release assets and prove they match the local
 * feed/installer facts. Names, sizes, and content hashes are all fail-closed:
 * the API's sha256 digest is preferred when present, otherwise the asset is
 * downloaded and streamed through sha256. Extra assets (other build legs) are
 * allowed; missing, duplicate, wrong-size, or hash-mismatched required assets fail.
 * @param {{releaseId: string|number, repository: string, version: string, installer: {name: string, size: number, sha256: string}, feed: {name: string, size: number, sha256: string}, token?: string, apiBase?: string, fetchImpl?: typeof fetch, allowLoopbackHttp?: boolean, timeoutMs?: number, downloadTimeoutMs?: number}} input
 */
export async function verifyDraftReleaseAssets({
  releaseId,
  repository,
  version,
  installer,
  feed,
  token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
  apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com',
  fetchImpl = fetch,
  allowLoopbackHttp = false,
  timeoutMs,
  downloadTimeoutMs,
}) {
  releaseChannel(version)
  if (typeof token !== 'string' || token.trim() === '')
    throw new Error('draft release verification requires GH_TOKEN or GITHUB_TOKEN')
  if (typeof fetchImpl !== 'function') throw new Error('draft release verification requires a fetch implementation')
  const releaseIdText = String(releaseId ?? '').trim()
  if (!/^[A-Za-z0-9_-]+$/u.test(releaseIdText))
    throw new Error(`invalid draft release id: ${JSON.stringify(releaseId)}`)
  if (typeof repository !== 'string' || !/^[^/\s]+\/[^/\s]+$/u.test(repository))
    throw new Error(`invalid GitHub repository: ${JSON.stringify(repository)}`)
  const apiTarget = resolveApiBase(apiBase, allowLoopbackHttp === true)
  const api = apiTarget.api
  const requestTimeoutMs = positiveTimeout(timeoutMs, 30_000, 'timeoutMs')
  const assetTimeoutMs = positiveTimeout(downloadTimeoutMs, 300_000, 'downloadTimeoutMs')
  for (const [label, expected] of [
    ['installer', installer],
    ['feed', feed],
  ]) {
    if (expected === null || typeof expected !== 'object') throw new Error(`missing expected ${label} facts`)
    if (typeof expected.name !== 'string' || expected.name === '') throw new Error(`expected ${label} name is missing`)
    if (!Number.isSafeInteger(expected.size) || expected.size < 0) throw new Error(`expected ${label} size is invalid`)
    if (typeof expected.sha256 !== 'string' || !/^[0-9a-f]{64}$/iu.test(expected.sha256))
      throw new Error(`expected ${label} sha256 is invalid`)
  }
  const releaseUrl = api + '/repos/' + repository + '/releases/' + encodeURIComponent(releaseIdText)
  const releaseResponse = await fetchApiJsonWithRedirects({
    fetchImpl,
    url: releaseUrl,
    token,
    api: apiTarget,
    allowLoopbackHttp: allowLoopbackHttp === true,
    timeoutMs: requestTimeoutMs,
    label: 'GitHub draft release request',
  })
  if (!releaseResponse.ok) {
    const snippet = await responseTextSnippet(releaseResponse)
    throw new Error(
      'GitHub draft release request failed (HTTP ' +
        String(releaseResponse.status) +
        ')' +
        (snippet === '' ? '' : ': ' + snippet),
    )
  }
  let release
  try {
    release = await releaseResponse.json()
  } catch {
    throw new Error('GitHub draft release response is not valid JSON')
  }
  if (release === null || typeof release !== 'object' || Array.isArray(release)) {
    throw new Error('GitHub draft release response is not an object')
  }
  if (release.draft !== true) {
    throw new Error('GitHub release ' + releaseIdText + ' is not a draft (draft=' + String(release.draft) + ')')
  }
  const expectedTag = 'v' + version
  if (release.tag_name !== expectedTag) {
    throw new Error(
      'GitHub draft release tag_name ' +
        JSON.stringify(release.tag_name) +
        ' does not match ' +
        JSON.stringify(expectedTag),
    )
  }
  const assets = []
  let next = api + '/repos/' + repository + '/releases/' + encodeURIComponent(releaseIdText) + '/assets?per_page=100'
  for (let page = 0; next !== null; page += 1) {
    if (page >= 10) throw new Error('GitHub draft assets pagination exceeded 10 pages')
    const pageUrl = next
    const response = await fetchApiJsonWithRedirects({
      fetchImpl,
      url: pageUrl,
      token,
      api: apiTarget,
      allowLoopbackHttp: allowLoopbackHttp === true,
      timeoutMs: requestTimeoutMs,
      label: 'GitHub draft assets request',
    })
    if (!response.ok) {
      const snippet = await responseTextSnippet(response)
      throw new Error(
        `GitHub draft assets request failed (HTTP ${String(response.status)})${snippet === '' ? '' : `: ${snippet}`}`,
      )
    }
    let pageAssets
    try {
      pageAssets = await response.json()
    } catch {
      throw new Error('GitHub draft assets response is not valid JSON')
    }
    if (!Array.isArray(pageAssets)) throw new Error('GitHub draft assets response is not an array')
    assets.push(...pageAssets)
    const linkHeader = typeof response.headers?.get === 'function' ? response.headers.get('link') : null
    next = nextLink(linkHeader, pageUrl, apiTarget, allowLoopbackHttp === true, 'GitHub draft assets')
  }
  const blockmaps = assets.filter(
    asset =>
      asset !== null && typeof asset === 'object' && typeof asset.name === 'string' && asset.name.endsWith('.blockmap'),
  )
  if (blockmaps.length > 0) {
    throw new Error('draft release must not contain blockmap assets: ' + blockmaps.map(asset => asset.name).join(', '))
  }
  const oppositeFeed = windowsFeedFileName(version) === WINDOWS_LATEST_FEED ? WINDOWS_BETA_FEED : WINDOWS_LATEST_FEED
  if (assets.some(asset => asset !== null && typeof asset === 'object' && asset.name === oppositeFeed)) {
    throw new Error(`draft release contains opposite-channel feed ${oppositeFeed} for version ${version}`)
  }
  const verified = []
  for (const [label, expected] of [
    ['installer', installer],
    ['feed', feed],
  ]) {
    const matches = assets.filter(asset => asset !== null && typeof asset === 'object' && asset.name === expected.name)
    if (matches.length === 0) throw new Error(`draft release is missing required ${label} asset: ${expected.name}`)
    if (matches.length > 1) throw new Error(`draft release has duplicate ${label} assets named ${expected.name}`)
    const asset = matches[0]
    if (!Number.isSafeInteger(asset.size) || asset.size !== expected.size) {
      throw new Error(`draft ${label} asset ${expected.name} size ${String(asset.size)} != local size ${expected.size}`)
    }
    const expectedHash = expected.sha256.toLowerCase()
    let hashSource
    const digestHash = parseSha256Digest(asset.digest)
    if (digestHash !== null) {
      if (digestHash !== expectedHash)
        throw new Error(`draft ${label} asset ${expected.name} sha256 digest does not match local bytes`)
      hashSource = 'digest'
    } else {
      const assetLabel = 'draft ' + label + ' asset ' + expected.name
      let initialUrl
      if (typeof asset.url === 'string' && asset.url !== '') {
        initialUrl = resolveSameOriginUrl(
          asset.url,
          api + '/',
          apiTarget,
          allowLoopbackHttp === true,
          assetLabel + ' URL',
        )
      } else if (asset.id !== undefined) {
        initialUrl = resolveSameOriginUrl(
          api + '/repos/' + repository + '/releases/assets/' + encodeURIComponent(String(asset.id)),
          api + '/',
          apiTarget,
          allowLoopbackHttp === true,
          assetLabel + ' URL',
        )
      } else {
        throw new Error(assetLabel + ' has no download URL')
      }
      const download = await downloadAssetWithRedirects({
        fetchImpl,
        initialUrl,
        token,
        api: apiTarget,
        allowLoopbackHttp: allowLoopbackHttp === true,
        timeoutMs: assetTimeoutMs,
        label: assetLabel,
      })
      if (!download.ok) {
        const snippet = await responseTextSnippet(download)
        throw new Error(
          `draft ${label} asset download failed (HTTP ${String(download.status)})${snippet === '' ? '' : `: ${snippet}`}`,
        )
      }
      const hashed = await hashResponseBody(download, 'sha256', 'hex')
      if (hashed.bytes !== expected.size)
        throw new Error(
          `draft ${label} asset ${expected.name} downloaded ${hashed.bytes} bytes, expected ${expected.size}`,
        )
      if (hashed.digest !== expectedHash)
        throw new Error(`draft ${label} asset ${expected.name} downloaded sha256 does not match local bytes`)
      hashSource = 'download'
    }
    verified.push({ role: label, name: expected.name, size: expected.size, sha256: expectedHash, hashSource })
  }
  return { releaseId: releaseIdText, assets: verified }
}

const USAGE = `Usage:
  node scripts/release/preflight/verify-windows-feed.mjs --release-dir <dir> --version <version> [options]

Options:
  --release-dir <dir>          electron-builder release output directory (required)
  --version <version>          canonical release version, e.g. 1.2.3 or 1.2.3-beta.1 (required)
  --draft-release-id <id>      also verify the draft GitHub Release assets (requires GITHUB_REPOSITORY and GH_TOKEN/GITHUB_TOKEN)
  --repository <owner/repo>    GitHub repository for draft mode (default: GITHUB_REPOSITORY)
  --api-url <url>              GitHub API base URL (default: GITHUB_API_URL or https://api.github.com; HTTPS required)
  --allow-insecure-loopback    test-only exception allowing an HTTP loopback API base URL
  --help                       print this help`

function parseArgs(argv) {
  const options = {
    releaseDir: undefined,
    version: undefined,
    draftReleaseId: undefined,
    repository: process.env.GITHUB_REPOSITORY,
    apiUrl: process.env.GITHUB_API_URL ?? 'https://api.github.com',
    allowInsecureLoopback: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const take = () => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`)
      index += 1
      return value
    }
    if (arg === '--release-dir') options.releaseDir = take()
    else if (arg === '--version') options.version = take()
    else if (arg === '--draft-release-id') options.draftReleaseId = take()
    else if (arg === '--repository') options.repository = take()
    else if (arg === '--api-url') options.apiUrl = take()
    else if (arg === '--allow-insecure-loopback' || arg === '--allow-loopback-http')
      options.allowInsecureLoopback = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (options.help) return options
  if (options.releaseDir === undefined || options.releaseDir === '') throw new Error('--release-dir is required')
  if (options.version === undefined || options.version === '') throw new Error('--version is required')
  return options
}

async function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  try {
    const local = await verifyWindowsFeedLocal({ releaseDir: options.releaseDir, version: options.version })
    console.log(
      `✓ Windows feed verified: ${local.feedName} (version ${options.version}, installer ${local.installerName}, ${local.installerSize} bytes, sha512 ${local.installerSha512})`,
    )
    if (options.draftReleaseId !== undefined) {
      if (options.draftReleaseId.trim() === '') throw new Error('--draft-release-id must not be empty')
      if (typeof options.repository !== 'string' || options.repository === '')
        throw new Error('draft verification requires --repository or GITHUB_REPOSITORY')
      const installerSha256 = await hashFile(local.installerPath, 'sha256', 'hex')
      const feedSha256 = await hashFile(local.feedPath, 'sha256', 'hex')
      const draft = await verifyDraftReleaseAssets({
        releaseId: options.draftReleaseId,
        repository: options.repository,
        version: options.version,
        installer: { name: local.installerName, size: local.installerSize, sha256: installerSha256 },
        feed: { name: local.feedName, size: local.feedSize, sha256: feedSha256 },
        apiBase: options.apiUrl,
        allowLoopbackHttp: options.allowInsecureLoopback === true,
      })
      for (const asset of draft.assets) {
        console.log(
          `✓ draft ${asset.role} asset verified: ${asset.name} (${asset.size} bytes, sha256 ${asset.sha256}, via ${asset.hashSource})`,
        )
      }
    }
    return 0
  } catch (error) {
    console.error(
      `✗ Windows update feed verification failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    return 1
  }
}

if (isCliEntry(import.meta.url)) {
  main(process.argv.slice(2))
    .then(code => {
      process.exitCode = code
    })
    .catch(error => {
      console.error(
        `✗ Windows update feed verification failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      process.exitCode = 1
    })
}
